// public/js/app/machines-reach.js — the desktop Machines page's owner UI for reverse reach.
//
// Reverse reach is a link H (the machine that GRANTS) dials TO B (the machine that is REACHED): B sits
// behind a NAT, H opens the connection. This file is only the owner-facing half of it — who may reach
// this machine (H) and which machines this one reaches through a link (B). The credentials themselves
// (grant mint/hash/verify, the attach token, the egress port) live on the server:
//
//   H  GET    /api/reach/grants       {ok, grants[], dialer[], refusals}
//   H  POST   /api/reach/grants       {peerInstanceId, scope, expiry}   admin + step-up
//   H  POST   /api/reach/grants       {url, code, scope, expiry}        admin + step-up (path C)
//   H  DELETE /api/reach/grants/:id                                     admin + step-up
//   B  GET    /api/reach/links        {ok, links[]}                     admin read
//   B  POST   /api/reach/offers       {ok, code, expiresAt, url}        admin + step-up (path C)
//   B  DELETE /api/reach/links/:id                                      admin + step-up
//
// Path C is the pool-free case and it is what makes this surface render on a machine
// with NO pool at all: a machine that can only connect OUT shows a one-time code, the operator types
// that code plus this machine's address into the other machine's dialog, and the other machine dials
// in. So B's section appears as soon as the routes exist (a machine that can be dialled may hold a
// link), and H's appears on an outbound-only machine even with no members to pick from.
//
// It is a SECOND module on purpose: public/js/app/machines-page.js is size-frozen
// (lint/file-size-freeze.json), so the page carries only four guarded call sites
// (machinesPageBodyHtml / loadMachinesPanel / machineCardHtml / machinesSelfCardHtml) and every byte of
// the surface lives here. The two-file split is invisible to the user: the same panel, the same card, the same CSS
// classes (`.machine-page-card`, `.mpc-access-head` / `-list` / `-text`, `.mpc-grant`, `.mpc-cred`,
// `.machine-modal*`, `.machines-page-note`) — this module adds NO stylesheet of its own, so light and
// dark come out of the same variables the rest of the page already reads.
//
//   * OLDER SERVERS HAVE NO REACH ROUTES. A 404 (or a transport error) on either GET is not an error
//     the user should ever see: the surface renders nothing at all and the page is exactly what it was
//     before this work. Only a non-404 failure gets a one-line note.
//   * Every server string goes through mEsc (the page's escape helper). Nothing here builds HTML from
//     an unescaped value.
//
// Plain classic script, loaded right after machines-page.js in public/index.html: top-level statements
// are function declarations and literal `var`s, and it is deliberately NOT strict mode.

// The cached read. `grants`/`dialer` come from /api/reach/grants, `links` from /api/reach/links;
// `error` is the one line a non-404 failure shows. An empty cache is the honest first paint.
// `absent` is the older-server answer (a 404, or no answer at all, on either route): the whole
// surface stays off the page, because there is nothing here that server could honour.
var _machinesReachState = {
  grants: [],
  dialer: [],
  links: [],
  error: '',
  absent: false,
};

// The mounted "Let a machine reach this one" dialog's overlay (the page's own dialog state is a
// different object — the two dialogs never share a variable).
var _machinesReachDialog = null;
// The mounted "Show a code" dialog (path C) — the same, kept separate.
var _machinesReachCodeDialog = null;
// Which mode the grant dialog opened in ('pool' | 'other'). Only a DEFAULT: once the radios exist the
// DOM is the source of truth (see machinesReachDialogMode), so a test that clicks a radio wins.
var _machinesReachMode = 'pool';

// The one transport string a machine row carries when this machine reached it through a link.
var MACHINES_REACH_TRANSPORT = 'reach';
// The words a grant shows once the OTHER machine forgot the link. Only a new grant fixes it,
// so the row says so instead of showing a dead "Connecting…".
var MACHINES_REACH_ORPHAN_TEXT = 'Not reachable — the other machine forgot this link';
// The empty state a machine that only connects out shows. It is a literal, so it is NOT mEsc'd —
// the bytes the operator reads are the bytes above.
var MACHINES_REACH_LINKS_EMPTY_TEXT = 'None yet. On a machine that only connects out, choose “Let a machine reach this one”, then enter this machine\'s address and a code from here.';
// Path C: what the code dialog says under the code (the server's own OFFER_TTL_MS is 10 minutes).
var MACHINES_REACH_CODE_VALID_TEXT = 'Valid for 10 minutes, and it works once.';

// ── read plumbing ───────────────────────────────────────────────────────────────────────────────
// The ONE plain sentence for a server code. The page's own helper is the map's front
// door (machines-page.js `machinesPagePlain` -> machinesErrorText); a bare unit realm that loaded
// only this file falls back to the caller's own sentence, so a code never becomes visible text and
// this module never throws for a missing global.
function machinesReachPlain(code, fallback) {
  if (typeof machinesPagePlain === 'function') return machinesPagePlain(code, fallback);
  return String(fallback || code || '');
}

/** `machinesPageJson` with the failure mode this surface needs: a transport error resolves to null. */
function machinesReachJson(path) {
  if (typeof machinesPageJson !== 'function') return Promise.resolve(null);
  try {
    return Promise.resolve(machinesPageJson(path)).catch(function () { return null; });
  } catch (error) {
    return Promise.resolve(null);
  }
}

/** true for the two "this server has no reach routes" answers: no response at all, or a 404. */
function machinesReachAbsent(result) {
  if (!result) return true;
  return Number(result.status) === 404;
}

/**
 * Fetch both routes, cache them, repaint. Called once per loadMachinesPanel (and after every write
 * here). A 404 or a transport error renders NOTHING, silently — an older server is not an error.
 */
function machinesReachLoad() {
  if (typeof machinesPageUrl !== 'function' || typeof fetch !== 'function') return Promise.resolve(false);
  return Promise.all([
    machinesReachJson(machinesPageUrl('/api/reach/grants')),
    machinesReachJson(machinesPageUrl('/api/reach/links')),
  ]).then(function (results) {
    var grantsResult = results[0];
    var linksResult = results[1];
    var error = '';
    _machinesReachState.grants = [];
    _machinesReachState.dialer = [];
    _machinesReachState.links = [];
    // OLDER SERVER: no reach routes at all. Either route missing (404, or no answer) turns the whole
    // surface off — including the button, which that server could not honour — and says nothing.
    if (machinesReachAbsent(grantsResult) || machinesReachAbsent(linksResult)) {
      _machinesReachState.error = '';
      _machinesReachState.absent = true;
      if (typeof renderMachinesPage === 'function') renderMachinesPage();
      return true;
    }
    _machinesReachState.absent = false;
    if (grantsResult && grantsResult.ok) {
      var grantsBody = grantsResult.data || {};
      _machinesReachState.grants = Array.isArray(grantsBody.grants) ? grantsBody.grants : [];
      _machinesReachState.dialer = Array.isArray(grantsBody.dialer) ? grantsBody.dialer : [];
    } else if (!machinesReachAbsent(grantsResult)) {
      error = machinesPageServerError(grantsResult.data, grantsResult.status);
    }
    if (linksResult && linksResult.ok) {
      var linksBody = linksResult.data || {};
      _machinesReachState.links = Array.isArray(linksBody.links) ? linksBody.links : [];
    } else if (!machinesReachAbsent(linksResult) && !error) {
      error = machinesPageServerError(linksResult.data, linksResult.status);
    }
    _machinesReachState.error = error;
    if (typeof renderMachinesPage === 'function') renderMachinesPage();
    return true;
  });
}

// ── reading a grant in words ─────────────────────────────────────────────────────
/** Every grant that is not revoked (a revoked grant appears nowhere). */
function machinesReachGrants() {
  return (_machinesReachState.grants || []).filter(function (grant) {
    return !!grant && (grant.revokedAt === null || grant.revokedAt === undefined);
  });
}

/** The peer's name: the grant's own copy, else the member row this page already has (the label ladder
 *  over it), else the fallback word — never the raw id. */
function machinesReachPeerName(grant) {
  var named = String((grant && grant.peerName) || '').trim();
  if (named) return named;
  var id = String((grant && grant.peerInstanceId) || '');
  var machines = (typeof _machinesPageState !== 'undefined' && _machinesPageState && Array.isArray(_machinesPageState.machines))
    ? _machinesPageState.machines
    : [];
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  if (lib) return lib.nameForId(id, machines, 'A machine');
  for (var i = 0; i < machines.length; i += 1) {
    var row = machines[i];
    if (String((row && row.instanceId) || '') === id) {
      return String(row.displayName || row.hostname || 'A machine');
    }
  }
  return 'A machine'; // no helper at all: a name, never the id or a dial url
}

/** Exactly two scopes, said in words. `drive` is the only one that may type. */
function machinesReachScopeWords(grant) {
  var scopes = (grant && Array.isArray(grant.scopes)) ? grant.scopes : [];
  return scopes.indexOf('drive') !== -1 ? 'View and drive' : 'View only';
}

/** expiresAt null is "Always"; otherwise the calendar day it stops (UTC, so the day is stable). */
function machinesReachExpiryWords(grant) {
  var at = grant ? grant.expiresAt : null;
  if (at === null || at === undefined) return 'Always';
  var ms = Number(at);
  if (!Number.isFinite(ms)) return 'Always';
  var pad = function (value) { return (value < 10 ? '0' : '') + value; };
  var date = new Date(ms);
  return 'Until ' + date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
}

/** lastUsedAt is stamped by the server on every accepted use; null is "Never". */
function machinesReachLastUsedWords(grant) {
  var at = grant ? grant.lastUsedAt : null;
  if (at === null || at === undefined || !Number(at)) return 'Never';
  var now = typeof machinesPageNow === 'function' ? machinesPageNow() : null;
  if (typeof machineAgoText !== 'function') return 'Never';
  return machineAgoText(Number(at), now);
}

/** The dial loop's state for one grant, or '' when it has no loop right now. */
function machinesReachDialerState(grantId) {
  var rows = _machinesReachState.dialer || [];
  var wanted = String(grantId || '');
  for (var i = 0; i < rows.length; i += 1) {
    if (String((rows[i] && rows[i].grantId) || '') === wanted) return String((rows[i] && rows[i].state) || '');
  }
  return '';
}

/**
 * The link state in words. An orphaned grant is checked FIRST — orphaning ends the dial
 * loop, so by the time the page reads the list there is usually no `dialer` row left to read.
 */
function machinesReachLinkWords(grant) {
  if (grant && grant.orphanedAt !== null && grant.orphanedAt !== undefined) {
    return { state: 'orphaned', text: MACHINES_REACH_ORPHAN_TEXT, bad: true };
  }
  var state = machinesReachDialerState(grant && grant.grantId);
  if (state === 'connected') return { state: 'connected', text: 'Connected', bad: false };
  if (state === 'connecting') return { state: 'connecting', text: 'Connecting…', bad: false };
  if (state === 'backoff') return { state: 'backoff', text: 'Waiting to retry', bad: false };
  if (state === 'orphaned') return { state: 'orphaned', text: MACHINES_REACH_ORPHAN_TEXT, bad: true };
  return { state: 'idle', text: 'Not connected', bad: false };
}

/** Path M: every machine the owner may hand a grant to — never a machine reached over a link. */
function machinesReachCandidates() {
  var machines = (typeof _machinesPageState !== 'undefined' && _machinesPageState && Array.isArray(_machinesPageState.machines))
    ? _machinesPageState.machines
    : [];
  return machines.filter(function (machine) {
    return String((machine && machine.transport) || '') !== MACHINES_REACH_TRANSPORT;
  });
}

/**
 * Path C: is THIS machine the one that can only connect out? It is the machine that GRANTS (H),
 * and the only one for which "another machine, not in any pool" is a thing to offer — a machine that
 * can be dialled is reached directly. Read from the same self settings the page already renders.
 */
function machinesReachOutboundOnly() {
  var self = (typeof _machinesPageState !== 'undefined' && _machinesPageState) ? _machinesPageState.selfSettings : null;
  return !!(self && self.outboundOnly);
}

/**
 * The "Outbound-only" toggle on This machine's card. It is the owner's explicit marker that this
 * machine accepts no inbound connections — the flag the reach sections above read (machinesReachOutboundOnly).
 * A pure presenter: it builds the button, and clicking it calls the page's own self-settings toggle with
 * an empty instance id (the self row). `settings` is _machinesPageState.selfSettings, whose outboundOnly
 * is a BOOLEAN (the server's /api/machine-self reply), so both spellings are accepted.
 */
function machinesReachSelfOutboundHtml(settings) {
  var on = !!(settings && (settings.outboundOnly === true || settings.outboundOnly === 1));
  return '<button type="button" class="mpc-btn" aria-pressed="' + (on ? 'true' : 'false') + '" title="Mark this machine as unable to accept connections. Other machines reach it through a link it dials, and it will not take a Memda Relay." onclick="machinesPageToggle(\'\',\'outboundOnly\')">' + (on ? '✓ Outbound-only' : 'Outbound-only') + '</button>';
}

// ── H: "Who can reach this machine" ──────────────────────────────────────────────
function machinesReachGrantRowHtml(grant) {
  var grantId = String((grant && grant.grantId) || '');
  var link = machinesReachLinkWords(grant);
  var meta = machinesReachScopeWords(grant) + ' · ' + machinesReachExpiryWords(grant) + ' · ' + machinesReachLastUsedWords(grant);
  return '<div class="mpc-grant" data-reach-grant="' + mEsc(grantId) + '">'
    + '<b class="mpc-access-text">' + mEsc(machinesReachPeerName(grant)) + '</b>'
    + '<span class="mpc-access-text">' + mEsc(meta) + '</span>'
    + '<span class="mpc-access-text' + (link.bad ? ' mpc-pending' : '') + '" data-reach-state="' + mEsc(link.state) + '">' + mEsc(link.text) + '</span>'
    + '<button type="button" class="mpc-btn mpc-access-btn mpc-danger" onclick="machinesReachRevoke(' + mEsc(JSON.stringify(grantId)) + ')">Revoke</button>'
    + '</div>';
}

/**
 * '' only when there is nothing this section could do: no grant to show, no machine in the pool to
 * grant to, AND this machine is not outbound-only. Path C adds that last case — an outbound-only
 * machine with no pool at all is exactly the machine that needs the "another machine" flow.
 */
function machinesReachGrantsSectionHtml() {
  var grants = machinesReachGrants();
  var candidates = machinesReachCandidates();
  var canOfferAnother = machinesReachOutboundOnly();
  if (!grants.length && !candidates.length && !canOfferAnother) return '';
  var rows = grants.map(machinesReachGrantRowHtml).join('');
  if (!rows) rows = '<div class="machines-page-note">No machine can reach this one yet.</div>';
  return '<section class="machine-page-card" data-reach-section="grants">'
    + '<div class="mpc-access-head">'
    + '<b>Who can reach this machine</b>'
    + '<button type="button" class="mpc-btn mpc-access-btn" onclick="machinesReachOpenDialog()"'
    + ((candidates.length || canOfferAnother) ? '' : ' disabled') + '>Let a machine reach this one</button>'
    + '</div>'
    + '<div class="mpc-access-list">' + rows + '</div>'
    + '</section>';
}

// ── B: "Machines reached through a link" ─────────────────────────────────────────────
function machinesReachLinkRowHtml(link) {
  var linkId = String((link && link.linkId) || '');
  var name = String((link && link.grantorName) || (link && link.grantorInstanceId) || 'A machine');
  var connected = !!(link && link.egressUrl);
  return '<div class="mpc-grant" data-reach-link="' + mEsc(linkId) + '">'
    + '<b class="mpc-access-text">' + mEsc(name) + '</b>'
    + '<span class="mpc-access-text" data-reach-state="' + (connected ? 'connected' : 'idle') + '">' + (connected ? 'Connected' : 'Not connected') + '</span>'
    + '<button type="button" class="mpc-btn mpc-access-btn mpc-danger" onclick="machinesReachForget(' + mEsc(JSON.stringify(linkId)) + ')">Forget</button>'
    + '</div>';
}

/**
 * Shown while this machine holds at least one link (the egress URL is what "connected" is), and
 * — Path C — even with no link at all, as long as this machine is one that can be dialled: its
 * "Show a code" button is the first step of the only flow that ends with a link here. An outbound-only
 * machine has nothing to show a code TO, so for it the section still waits for a real link.
 */
function machinesReachLinksSectionHtml() {
  var links = _machinesReachState.links || [];
  if (!links.length && machinesReachOutboundOnly()) return '';
  var rows = links.map(machinesReachLinkRowHtml).join('');
  if (!rows) rows = '<div class="machines-page-note">' + MACHINES_REACH_LINKS_EMPTY_TEXT + '</div>';
  return '<section class="machine-page-card" data-reach-section="links">'
    + '<div class="mpc-access-head">'
    + '<b>Machines reached through a link</b>'
    + '<button type="button" class="mpc-btn mpc-access-btn" onclick="machinesReachShowCode()">Show a reach code</button>'
    + '</div>'
    + '<div class="mpc-access-list">' + rows + '</div>'
    + '</section>';
}

/** Both sections plus the one-line note a non-404 load failure leaves. '' for an older server. */
function machinesReachSectionsHtml() {
  if (_machinesReachState.absent) return '';
  // The reader sees a plain sentence; the raw code the server sent rides `data-code`.
  var note = _machinesReachState.error
    ? '<div class="machines-page-note" data-code="' + mEsc(_machinesReachState.error) + '">'
      + mEsc(machinesReachPlain(_machinesReachState.error, 'Could not load reach links — retrying'))
      + '</div>'
    : '';
  return machinesReachGrantsSectionHtml() + machinesReachLinksSectionHtml() + note;
}

/**
 * The page's placement seam: an outbound-only machine (the one behind the NAT) puts the
 * section FIRST, above the self card; every other machine puts it after the cards. `cards`, `suspect`
 * and `rows` are exactly the three pieces machinesPageBodyHtml already built.
 */
function machinesReachPageHtml(cards, suspect, rows) {
  var base = String(cards == null ? '' : cards) + String(suspect == null ? '' : suspect) + String(rows == null ? '' : rows);
  var extra = machinesReachSectionsHtml();
  if (!extra) return base;
  var self = (typeof _machinesPageState !== 'undefined' && _machinesPageState) ? _machinesPageState.selfSettings : null;
  return (self && self.outboundOnly) ? extra + base : base + extra;
}

/** The machine card's chip: a row this machine reached over a link says so. */
function machinesReachChipHtml(machine) {
  if (!machine || String(machine.transport || '') !== MACHINES_REACH_TRANSPORT) return '';
  return '<span class="mpc-cred" data-cred="reach" title="Reached through a link">Through a link</span>';
}

// ── the self card's "isolated" chip ─────────────────────────────────────────────
// When the outbound-only fact is IN FORCE and NO link of any kind is up, This machine's own card says
// so — once, and it is dismissible (design rule: every warning is dismissible).
// The chip reuses the page's own warn chip (`.mpc-chip[data-chip-tone="warn"]`) and the same
// localStorage-fingerprint dismissal the successor warnings use: the dismissal is kept under one
// fingerprint (this machine's id), so the chip stays hidden until a different machine is the isolated
// one. The read/write is inside try/catch and a blocked read claims nothing is dismissed, exactly like
// public/js/restart-banner-policy.js and public/js/machine-successor-view.js.
var MACHINES_REACH_ISOLATED_DISMISS_KEY = 'ctm.machines.isolatedDismissed';
var MACHINES_REACH_ISOLATED_TEXT = 'Isolated — no outbound links';

/** The `/api/machine-self` link block the page cached on its last load, or null (an older server). */
function machinesReachIsolatedStatus() {
  var s = (typeof _machinesPageState !== 'undefined' && _machinesPageState) ? _machinesPageState.selfLinkStatus : null;
  return (s && typeof s === 'object') ? s : null;
}

/** The chip's fingerprint: one isolation per machine id, so a dismissal sticks for THIS machine. */
function machinesReachIsolatedFingerprint() {
  var id = (typeof _machinesPageState !== 'undefined' && _machinesPageState) ? String(_machinesPageState.selfInstanceId || '') : '';
  return 'isolated:' + id;
}

/** The ONE global object the dismissal store rides (the same lookup machine-successor-view.js uses). */
function machinesReachIsolatedRoot() {
  if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
  if (typeof window !== 'undefined' && window) return window;
  return null;
}
/** The dismissal store, or null (a bare realm, private mode, or a blocked read) — never a throw. */
function machinesReachIsolatedStorage() {
  try { var g = machinesReachIsolatedRoot(); return (g && g.localStorage) ? g.localStorage : null; }
  catch (error) { return null; /* expected: storage access refused outright — the chip still shows */ }
}
function machinesReachIsolatedDismissedMap() {
  try {
    var store = machinesReachIsolatedStorage();
    var raw = store ? store.getItem(MACHINES_REACH_ISOLATED_DISMISS_KEY) : null;
    var parsed = raw ? JSON.parse(raw) : null;
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (error) { return {}; /* expected: private mode / corrupt record — nothing is dismissed, the chip shows */ }
}
function machinesReachIsolatedDismissed() {
  return machinesReachIsolatedDismissedMap()[machinesReachIsolatedFingerprint()] === true;
}

/**
 * Dismiss the chip for this machine (every warning is dismissible). The `node` is the × button the
 * chip rendered; its own container is removed from the DOM right away — the same "hide it now, then
 * remember it" the successor warnings do — so a realm with no localStorage still hides it for the
 * session. Never throws.
 */
function machinesReachDismissIsolated(node) {
  try {
    var store = machinesReachIsolatedStorage();
    if (store) {
      var map = machinesReachIsolatedDismissedMap();
      map[machinesReachIsolatedFingerprint()] = true;
      store.setItem(MACHINES_REACH_ISOLATED_DISMISS_KEY, JSON.stringify(map));
    }
  } catch (error) { /* expected: storage blocked — the chip is still removed from the DOM for this session */ }
  var el = (node && typeof node.closest === 'function') ? node.closest('[data-el="A17"]') : null;
  if (el && el.parentNode) el.parentNode.removeChild(el);
  return true;
}

/**
 * The self card's isolated chip: shown only while the fact is in force AND `isolated` is true,
 * and only until the owner dismisses it. '' in every other case — in force with a live link, the fact
 * off, an older server with no link block, or a dismissed chip — so the card is byte-identical to
 * before this work. Pure apart from the one localStorage dismissal read.
 */
function machinesReachIsolatedChipHtml() {
  var status = machinesReachIsolatedStatus();
  if (!status || status.inForce !== true || status.isolated !== true) return '';
  if (machinesReachIsolatedDismissed()) return '';
  return '<div class="mpc-note mpc-isolated" role="status" data-el="A17">'
    + '<span class="mpc-chip" data-chip-tone="warn" title="This machine dials out, but no link to another machine is up">' + mEsc(MACHINES_REACH_ISOLATED_TEXT) + '</span> '
    + '<button type="button" class="mpc-btn machine-isolated-dismiss" onclick="machinesReachDismissIsolated(this)" title="Dismiss" aria-label="Dismiss">&times;</button>'
    + '</div>';
}

// ── the dialog (path M: pick the machine, then the scope, then how long) ──────────────────────────
function machinesReachEl(id) {
  if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return null;
  return document.getElementById(id);
}

function machinesReachDialogHtml() {
  var options = machinesReachCandidates().map(function (machine) {
    var id = String((machine && machine.instanceId) || '');
    var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null; // A name, never the id or a dial url
    var name = lib ? lib.nameOf(machine, 'A machine') : String((machine && (machine.displayName || machine.hostname)) || 'A machine');
    return '<option value="' + mEsc(id) + '">' + mEsc(name) + '</option>';
  }).join('');
  // Path C: with nothing in the pool there is no machine to pick, so the dialog OPENS in
  // "Another machine" — the only mode that can work on a machine that has no pool at all.
  _machinesReachMode = machinesReachCandidates().length ? 'pool' : 'other';
  var poolChecked = _machinesReachMode === 'pool';
  return '<div class="machine-modal" role="dialog" aria-modal="true" aria-labelledby="machines-reach-title">'
    + '<h3 id="machines-reach-title">Let a machine reach this one</h3>'
    + '<p class="machine-modal-sub">Which machine, then what it may do here.</p>'
    + '<div class="mpc-reach-choices" role="radiogroup" aria-label="Which machine">'
    + '<label class="mpc-trust"><input type="radio" name="reach-mode" id="reach-mode-pool" value="pool"'
    + (poolChecked ? ' checked' : '') + ' onchange="machinesReachDialogUpdate()">A machine in this pool</label>'
    + '<label class="mpc-trust"><input type="radio" name="reach-mode" id="reach-mode-other" value="other"'
    + (poolChecked ? '' : ' checked') + ' onchange="machinesReachDialogUpdate()">Another machine</label>'
    + '</div>'
    + '<div id="reach-pool-row"' + (poolChecked ? '' : ' hidden') + '>'
    + '<label class="machine-modal-label" for="reach-peer">Machine</label>'
    + '<select id="reach-peer" class="machine-modal-input">' + options + '</select>'
    + '</div>'
    + '<div id="reach-other-row"' + (poolChecked ? ' hidden' : '') + '>'
    + '<label class="machine-modal-label" for="reach-url">Address</label>'
    + '<input id="reach-url" class="machine-modal-input" type="text" spellcheck="false" autocomplete="off"'
    + ' placeholder="http://192.0.2.10:3456" oninput="machinesReachDialogUpdate()">'
    + '<label class="machine-modal-label" for="reach-code">Code</label>'
    + '<input id="reach-code" class="machine-modal-input" type="text" spellcheck="false" autocomplete="off"'
    + ' placeholder="XXXX-XXXX" oninput="machinesReachDialogUpdate()">'
    + '<p class="machine-modal-sub">On the other machine, choose “Show a code” and type what it shows here.</p>'
    + '</div>'
    + '<div class="machine-modal-label">What it may do</div>'
    + '<div class="mpc-reach-choices" role="radiogroup" aria-label="What it may do">'
    + '<label class="mpc-trust"><input type="radio" name="reach-scope" id="reach-scope-read" value="read" onchange="machinesReachDialogUpdate()">View only</label>'
    + '<label class="mpc-trust"><input type="radio" name="reach-scope" id="reach-scope-drive" value="drive" onchange="machinesReachDialogUpdate()">View and drive</label>'
    + '</div>'
    + '<div class="machine-modal-label">For how long</div>'
    + '<div class="mpc-reach-choices" role="radiogroup" aria-label="For how long">'
    + '<label class="mpc-trust"><input type="radio" name="reach-expiry" id="reach-expiry-never" value="never" checked onchange="machinesReachDialogUpdate()">Always</label>'
    + '<label class="mpc-trust"><input type="radio" name="reach-expiry" id="reach-expiry-30d" value="30d" onchange="machinesReachDialogUpdate()">For 30 days</label>'
    + '</div>'
    + '<p class="machine-modal-sub">View and drive lets anyone using that machine — including a phone paired with it — type into this machine\'s sessions.</p>'
    + '<div id="reach-error" class="machine-modal-error" role="status" aria-live="polite"></div>'
    + '<div class="machine-modal-actions">'
    + '<button type="button" class="mpc-btn" onclick="machinesReachCloseDialog()">Cancel</button>'
    + '<button type="button" class="mpc-btn mpc-primary" id="reach-submit" disabled onclick="machinesReachSubmit()">Let it reach</button>'
    + '</div>'
    + '</div>';
}

function machinesReachDialogNote(text, code) {
  var node = machinesReachEl('reach-error');
  if (!node) return false;
  node.textContent = String(text || '');
  node.classList.toggle('bad', !!text);
  // `code` is the raw server code and it is only ever an attribute — never the sentence.
  if (typeof node.setAttribute === 'function') node.setAttribute('data-code', text ? String(code || '') : '');
  return true;
}

function machinesReachCloseDialog() {
  if (_machinesReachDialog && _machinesReachDialog.parentNode) {
    _machinesReachDialog.parentNode.removeChild(_machinesReachDialog);
  }
  _machinesReachDialog = null;
  return true;
}

function machinesReachOpenDialog() {
  if (typeof _machinesPageMountDialog !== 'function') return null;
  machinesReachCloseDialog();
  _machinesReachDialog = _machinesPageMountDialog(machinesReachDialogHtml());
  machinesReachDialogUpdate();
  return _machinesReachDialog;
}

/** The chosen scope: '' until the owner picks one. There is NO preselection (the choice is the act). */
function machinesReachChosenScope() {
  var drive = machinesReachEl('reach-scope-drive');
  if (drive && drive.checked) return 'drive';
  var read = machinesReachEl('reach-scope-read');
  if (read && read.checked) return 'read';
  return '';
}

function machinesReachChosenExpiry() {
  var thirty = machinesReachEl('reach-expiry-30d');
  return (thirty && thirty.checked) ? '30d' : 'never';
}

/** The path-C inputs, trimmed. Empty string means "not filled in yet". */
function machinesReachOtherUrl() {
  var node = machinesReachEl('reach-url');
  return String((node && node.value) || '').trim();
}

function machinesReachOtherCode() {
  var node = machinesReachEl('reach-code');
  return String((node && node.value) || '').trim();
}

function machinesReachPoolPeerId() {
  var node = machinesReachEl('reach-peer');
  return String((node && node.value) || '').trim();
}

/** The mode the radios say, falling back to the one the dialog OPENED in (a DOM-less harness). */
function machinesReachDialogMode() {
  var other = machinesReachEl('reach-mode-other');
  if (other && other.checked) return 'other';
  var pool = machinesReachEl('reach-mode-pool');
  if (pool && pool.checked) return 'pool';
  return _machinesReachMode === 'other' ? 'other' : 'pool';
}

/**
 * Enable Submit only once the CHOSEN mode's inputs and the scope are filled — pool needs a machine,
 * "another machine" needs BOTH the address and the code — and reveal that mode's row. Same gate the
 * dialog's own `disabled` starts at.
 */
function machinesReachDialogUpdate() {
  var mode = machinesReachDialogMode();
  var poolRow = machinesReachEl('reach-pool-row');
  if (poolRow) poolRow.hidden = mode !== 'pool';
  var otherRow = machinesReachEl('reach-other-row');
  if (otherRow) otherRow.hidden = mode !== 'other';
  var ready = !!machinesReachChosenScope()
    && (mode === 'other' ? (!!machinesReachOtherUrl() && !!machinesReachOtherCode()) : !!machinesReachPoolPeerId());
  var submit = machinesReachEl('reach-submit');
  if (submit) submit.disabled = !ready;
  return ready;
}

function machinesReachSubmit() {
  var scope = machinesReachChosenScope();
  if (!scope) {
    machinesReachDialogNote('Pick what it may do first.');
    return Promise.resolve(false);
  }
  var mode = machinesReachDialogMode();
  var payload = null;
  if (mode === 'other') {
    var url = machinesReachOtherUrl();
    var code = machinesReachOtherCode();
    if (!url) {
      machinesReachDialogNote('Enter the other machine\'s address first.');
      return Promise.resolve(false);
    }
    if (!code) {
      machinesReachDialogNote('Enter the code from the other machine first.');
      return Promise.resolve(false);
    }
    payload = { url: url, code: code, scope: scope, expiry: machinesReachChosenExpiry() };
  } else {
    var peerInstanceId = machinesReachPoolPeerId();
    if (!peerInstanceId) {
      machinesReachDialogNote('Pick a machine first.');
      return Promise.resolve(false);
    }
    payload = { peerInstanceId: peerInstanceId, scope: scope, expiry: machinesReachChosenExpiry() };
  }
  return machinesPageJson(machinesPageUrl('/api/reach/grants'), {
    method: 'POST',
    body: payload,
  }).then(function (result) {
    if (!result.ok) {
      // The server's refusal is read through the page's ONE plain-sentence path — the
      // same one Remove and Review use — so the reader never sees the raw code (it rides the toast's
      // and the dialog note's `data-code`).
      var code = machinesPageServerError(result.data, result.status);
      machinesReachDialogNote(machinesReachPlain(code, "Couldn't let it reach this machine — try again"), code);
      machinesPageToast(machinesReachPlain(code, "Couldn't let it reach this machine — try again"), code);
      return false;
    }
    machinesReachCloseDialog();
    return machinesReachLoad();
  }).catch(function (error) {
    // REPORT: a transport failure keeps the dialog open with a plain sentence, so the owner can retry.
    var reason = (error && error.message) || 'reach_failed';
    machinesReachDialogNote(machinesReachPlain(reason, 'Could not reach this machine — try again'), reason);
    return false;
  });
}

// ── the two row actions ───────────────────────────────────────────────────────────────────
function machinesReachRevoke(grantId) {
  var id = String(grantId || '');
  if (!id) return Promise.resolve(false);
  return machinesPageJson(machinesPageUrl('/api/reach/grants/' + encodeURIComponent(id)), { method: 'DELETE' })
    .then(function (result) {
      if (!result.ok) {
        var code = machinesPageServerError(result.data, result.status);
        machinesPageToast(machinesReachPlain(code, "Couldn't revoke that access — try again"), code);
        return false;
      }
      machinesPageToast('Revoked.');
      return machinesReachLoad();
    })
    .catch(function (error) {
      // REPORT: a failed revoke must not look like a successful one.
      var reason = (error && error.message) || 'reach_revoke_failed';
      machinesPageToast(machinesReachPlain(reason, "Couldn't revoke that access — try again"), reason);
      return false;
    });
}

function machinesReachForget(linkId) {
  var id = String(linkId || '');
  if (!id) return Promise.resolve(false);
  return machinesPageJson(machinesPageUrl('/api/reach/links/' + encodeURIComponent(id)), { method: 'DELETE' })
    .then(function (result) {
      if (!result.ok) {
        var code = machinesPageServerError(result.data, result.status);
        machinesPageToast(machinesReachPlain(code, "Couldn't forget that link — try again"), code);
        return false;
      }
      machinesPageToast('Forgotten.');
      return machinesReachLoad();
    })
    .catch(function (error) {
      // REPORT: a failed forget must not look like a successful one.
      var reason = (error && error.message) || 'reach_forget_failed';
      machinesPageToast(machinesReachPlain(reason, "Couldn't forget that link — try again"), reason);
      return false;
    });
}

// ── B: "Show a code" (path C: the one-time code, shown large) ───────────────────────────────
// The same shell the pairing dialog builds (machines-page.js `openShowCodeDialog`: mount, then fill),
// styled with the page's own `.machine-code-value` — so the code is as legible here as it is there.
function machinesReachCodeDialogHtml() {
  return '<div class="machine-modal" role="dialog" aria-modal="true" aria-labelledby="machines-reach-code-title">'
    + '<h3 id="machines-reach-code-title">Let another machine reach this one</h3>'
    + '<p class="machine-modal-sub">On the other machine, choose “Let a machine reach this one”, then “Another machine”, and enter this address and this code.</p>'
    + '<div id="machines-reach-code-value" class="machine-code-value" role="status" aria-live="polite" data-reach-code="">…</div>'
    + '<div class="machine-modal-label">Address</div>'
    + '<div id="machines-reach-code-url" class="machine-modal-input" data-reach-code-url="">…</div>'
    + '<p class="machine-modal-sub">' + MACHINES_REACH_CODE_VALID_TEXT + '</p>'
    + '<div id="machines-reach-code-error" class="machine-modal-error" role="status" aria-live="polite"></div>'
    + '<div class="machine-modal-actions"><button type="button" class="mpc-btn" onclick="machinesReachCloseCodeDialog()">Done</button></div>'
    + '</div>';
}

function machinesReachCodeDialogFill(data) {
  var code = String((data && data.code) || '');
  var url = String((data && data.url) || '');
  var value = machinesReachEl('machines-reach-code-value');
  if (value) {
    value.textContent = code || '—';
    value.setAttribute('data-reach-code', code);
  }
  var address = machinesReachEl('machines-reach-code-url');
  if (address) {
    address.textContent = url || 'This machine has no address the other machine can dial.';
    address.setAttribute('data-reach-code-url', url);
  }
  return true;
}

function machinesReachCodeDialogNote(text, code) {
  var node = machinesReachEl('machines-reach-code-error');
  if (!node) return false;
  node.textContent = String(text || '');
  // The raw code is an attribute only — the visible line is always the plain sentence.
  if (typeof node.setAttribute === 'function') node.setAttribute('data-code', text ? String(code || '') : '');
  return true;
}

function machinesReachCloseCodeDialog() {
  if (_machinesReachCodeDialog && _machinesReachCodeDialog.parentNode) {
    _machinesReachCodeDialog.parentNode.removeChild(_machinesReachCodeDialog);
  }
  _machinesReachCodeDialog = null;
  return true;
}

/**
 * Path C step 1: mint a code and show it. The code is returned exactly ONCE (the server keeps
 * only its hash), so this dialog is the single moment it exists for the operator — the address beside
 * it is the server's own `url`, never a value the page invented.
 */
function machinesReachShowCode() {
  if (typeof _machinesPageMountDialog !== 'function') return Promise.resolve(false);
  machinesReachCloseCodeDialog();
  _machinesReachCodeDialog = _machinesPageMountDialog(machinesReachCodeDialogHtml());
  return machinesPageJson(machinesPageUrl('/api/reach/offers'), { method: 'POST', body: {} })
    .then(function (result) {
      if (!result.ok) {
        var code = machinesPageServerError(result.data, result.status);
        var plain = machinesReachPlain(code, "Couldn't make a code — try again");
        machinesReachCodeDialogNote(plain, code);
        machinesPageToast(plain, code);
        return false;
      }
      machinesReachCodeDialogFill(result.data || {});
      return true;
    })
    .catch(function (error) {
      // REPORT: the offer failure stays in the dialog so the owner can retry.
      var reason = (error && error.message) || 'reach_offer_failed';
      machinesReachCodeDialogNote(machinesReachPlain(reason, "Couldn't make a code — try again"), reason);
      return false;
    });
}
