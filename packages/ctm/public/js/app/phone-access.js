// public/js/app/phone-access.js — the desktop half of the owner's ONE approval.
//
// The phone pairs on the anchor (coordinator, else first public machine) and shows a 6-digit code.
// This module is what the owner actually reads and
// clicks: a toast the moment a request shows up, one dialog that names exactly what the approval
// grants, and a "Phone access" card in Setup → Access.
//
//   GET  /api/phone-access/plan     -> {ok, anchor, machines[], pendingRequests[]}
//   POST /api/phone-access/approve  -> {ok, results[]}
//   POST /api/phone-access/reject   -> {ok}
//
// ALL THREE routes are admin + loopbackOnly on the server (lib/api/phone-access.js). A phone, a
// relay origin or any other non-loopback caller gets 401/403/404 — and this module then shows
// NOTHING at all, silently: an older server has no such route either, and neither case is an error
// the owner should ever see. That is the whole of `phoneAccessStopForLife`.
//
// Added the other
// half of that distinction: a hub RESTART is a transport error on every open page, so a failed read
// now backs off (15 s → 30 s → 60 s,
// reset by the next OK) instead of ending the surface for the page's life, and a pending request
// names its machine, its origin host and its device, can be rejected as well as approved, and stays
// visible in a top-bar chip until it is decided.
//
// It is a plain classic script loaded right after machines-reach.js in public/index.html: top-level
// statements are function declarations and literal `var`s, and it is deliberately NOT strict mode.
// The dialog reuses machines-reach.js's markup classes (`.machine-modal*`, `.mpc-reach-choices`,
// `.mpc-trust`), so light and dark come out of the same variables the rest of the page reads.

// Poll cadence while the tab is visible (15 s). The timer stops when the page is
// hidden and when the server says this surface does not exist here.
var PHONE_ACCESS_POLL_MS = 15000;
// A transient failure (a restarting CTM, a dropped fetch) backs off to this ceiling and never
// stops the surface — the page outlives the restart. Reset to PHONE_ACCESS_POLL_MS by the next OK.
var PHONE_ACCESS_POLL_MAX_MS = 60000;
// A long-enough toast that the owner notices it, short enough that it does not linger.
var PHONE_ACCESS_TOAST_MS = 15000;
var PHONE_ACCESS_PLAN_PATH = '/api/phone-access/plan';
var PHONE_ACCESS_APPROVE_PATH = '/api/phone-access/approve';
// The hub's own refuse path (lib/api/phone-access.js; admin + loopbackOnly like its siblings).
var PHONE_ACCESS_REJECT_PATH = '/api/phone-access/reject';
// An Approve from the need-you inbox
// carries no scope choice, so it grants the minimal one — the same `read` the server itself falls back
// to for a request that names no scopes (lib/mobile-auth-device-tokens.js `normalizeScopes`). The
// dialog's "View and drive" stays the deliberate way to grant more.
var PHONE_ACCESS_INBOX_SCOPE = 'read';
// The id this surface registers its need-you items under (`registerExternalAsks`, owner-asks-inbox.js).
var PHONE_ACCESS_INBOX_SOURCE = 'phone-access';
// The three answers that mean "there is no such surface here" (a non-loopback caller, and an
// older server). Any of them stops polling for the page's life.
var PHONE_ACCESS_ABSENT_STATUSES = [401, 403, 404];
// The dialog's machine checkbox ids, by index into plan.machines. An INDEX, not the instanceId: an
// id is a DOM id, and a machine name or instanceId is server-controlled text.
var PHONE_ACCESS_MACHINE_PREFIX = 'phone-access-machine-';
var PHONE_ACCESS_CARD_ID = 'phone-access-card';
// The top-bar chip (a `.topbar-util-btn`, mounted by this module — no public/index.html edit).
var PHONE_ACCESS_CHIP_ID = 'phone-access-chip';
// A `phone-access-changed` poke
// (the hub saw the pushed pairing set change) re-polls at most once per this window. A poke inside an
// open window is remembered and one trailing poll fires when it closes, so a burst is coalesced and
// nothing is lost.
var PHONE_ACCESS_POKE_COALESCE_MS = 1000;
var PHONE_ACCESS_OWNER_ACCOUNT_ID = 'desktop-owner-account';
var PHONE_ACCESS_TOPBAR_RIGHT = '.topbar-right';

// The last good plan (the card and the dialog both render from it), the mounted card, the mounted
// dialog, and the request the dialog is about.
var _phoneAccessPlan = null;
var _phoneAccessCard = null;
var _phoneAccessDialog = null;
var _phoneAccessPendingRequest = null;
// The mounted top-bar chip. Created on demand, removed when nothing is pending.
var _phoneAccessChip = null;
// The current backoff: PHONE_ACCESS_POLL_MS after an OK, doubled per failure up to the ceiling.
var _phoneAccessDelayMs = PHONE_ACCESS_POLL_MS;
// requestId -> true, for the page's life: a request the owner has already been told about is never
// toasted twice.
var _phoneAccessSeenRequests = Object.create(null);
// The one poll timer, and the two latches. `_phoneAccessStopped` is permanent.
var _phoneAccessTimer = null;
var _phoneAccessStopped = false;
var _phoneAccessVisibilityBound = false;
var _phoneAccessObserverBound = false;
var _phoneAccessObserver = null;
// The coalesce window a poke opens, and whether a poke arrived inside it (one
// trailing poll is then owed when the window closes).
var _phoneAccessPokeTimer = null;
var _phoneAccessPokePending = false;

// The machines-page.js precedent: the timer is an injectable seam so a test can prove when it
// stops without sleeping. `set` returns null in a realm with no timer at all (a DOM-less harness).
var _phoneAccessTimers = {
  set: function (fn, ms) {
    if (typeof setTimeout !== 'function') return null;
    return setTimeout(fn, ms);
  },
  clear: function (id) {
    if (id == null) return false;
    if (typeof clearTimeout === 'function') clearTimeout(id);
    return true;
  },
};

function phoneAccessSetTimers(next) {
  if (!next) return _phoneAccessTimers;
  if (typeof next.set === 'function') _phoneAccessTimers.set = next.set;
  if (typeof next.clear === 'function') _phoneAccessTimers.clear = next.clear;
  return _phoneAccessTimers;
}

// ── small helpers ────────────────────────────────────────────────────────────────────────────────
function phoneAccessEl(id) {
  if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return null;
  return document.getElementById(id);
}

/** The page's own escape helper (machines-page.js `mEsc`, public/js/core/01-util.js `escHtml`). */
function phoneAccessEsc(value) {
  if (typeof mEsc === 'function') return mEsc(value);
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The phone's 6-digit code, grouped 3 + 3, exactly as the phone shows it. */
function phoneAccessGroupCode(code) {
  var value = String(code == null ? '' : code).replace(/\s+/g, '');
  if (value.length <= 3) return value;
  return value.slice(0, 3) + ' ' + value.slice(3);
}

/**
 * The one sentence the owner reads, from the pending entry — which device asked, and which
 * machine it wants. Both halves are server strings and both have a spoken fallback, so a request from
 * an older server (no deviceHint/machineName) still reads as a sentence.
 */
function phoneAccessRequestText(request) {
  var row = request && typeof request === 'object' ? request : {};
  var device = String(row.deviceHint || '') || 'A phone';
  var machine = String(row.machineName || '') || 'a machine';
  return device + ' asks to access ' + machine + ' — code ' + phoneAccessGroupCode(row.code);
}

/** The host of the URL the phone opened ('https://box-b.r.example.com' -> 'box-b.r.example.com'), else ''. */
function phoneAccessOriginHost(origin) {
  var value = String(origin == null ? '' : origin);
  if (!value) return '';
  try {
    if (typeof URL === 'function') return String(new URL(value).host || '');
  } catch (error) {
    return ''; // expected: an origin the realm cannot parse shows no host at all
  }
  return '';
}

/** A machine's name: the plan's own copy, else the ladder over the plan's rows, else a stable
 *  placeholder — never the raw id (an id is not a label). */
function phoneAccessMachineName(instanceId) {
  var id = String(instanceId || '');
  var machines = (_phoneAccessPlan && Array.isArray(_phoneAccessPlan.machines)) ? _phoneAccessPlan.machines : [];
  for (var i = 0; i < machines.length; i += 1) {
    if (String((machines[i] && machines[i].instanceId) || '') === id) {
      return String(machines[i].name || machines[i].displayName || 'A machine');
    }
  }
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null; // A machine the plan has no row for
  return lib ? lib.nameForId(id, machines, 'A machine') : 'A machine';
}

/** The dialog's checkbox label: "(this computer)" marks the machine the owner is sitting at. */
function phoneAccessMachineLabel(machine) {
  var row = machine && typeof machine === 'object' ? machine : {};
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null; // The ONE ladder, never the id
  var name = String(row.name || row.displayName || '') || (lib ? lib.nameOf(row, 'A machine') : 'A machine');
  return String(row.role || '') === 'self' ? name + ' (this computer)' : name;
}

/** True while this page is on screen (hidden pages do not poll). */
function phoneAccessPageVisible() {
  if (typeof document === 'undefined' || !document) return false;
  var state = document.visibilityState;
  if (typeof state === 'string' && state) return state === 'visible';
  if (typeof document.hidden === 'boolean') return !document.hidden;
  return true;
}

// ── the read (the plan) ───────────────────────────────────────────────────────────────────────
/** `machinesPageJson` with this surface's failure mode: a transport error resolves to null. */
function phoneAccessJson(path, options) {
  if (typeof machinesPageJson !== 'function' || typeof machinesPageUrl !== 'function') return Promise.resolve(null);
  try {
    return Promise.resolve(machinesPageJson(machinesPageUrl(path), options)).catch(function () {
      return null; // REPORT: a transport error is the "not loopback / older server" answer, handled by the caller
    });
  } catch (error) {
    return Promise.resolve(null); // expected: a synchronous fetch failure is the same answer
  }
}

function phoneAccessLoad() {
  return phoneAccessJson(PHONE_ACCESS_PLAN_PATH);
}

/** Stop for the page's life: no more requests, no more timers, nothing rendered. */
function phoneAccessStopForLife() {
  _phoneAccessStopped = true;
  phoneAccessStopPolling();
  // This surface is over here, so its items leave the inbox with it — a 401/403/404 is
  // permanent, and nothing would ever come along to clear them.
  phoneAccessSyncInbox(null);
  return true;
}

function phoneAccessStopPolling() {
  if (_phoneAccessTimer == null) return false;
  _phoneAccessTimers.clear(_phoneAccessTimer);
  _phoneAccessTimer = null;
  return true;
}

function phoneAccessIsPolling() {
  return _phoneAccessTimer != null;
}

/**
 * The hub saw the pushed pairing set change, so re-read the plan now
 * rather than waiting for the next 15 s tick. Coalesced: at most one poll per
 * PHONE_ACCESS_POKE_COALESCE_MS window, with a trailing poll when a poke lands inside an open window —
 * a burst costs two polls at most and nothing is lost. Stopped (or hidden) pages keep today's
 * behaviour and ignore the poke.
 */
function phoneAccessOnChanged() {
  if (_phoneAccessStopped) return false;
  if (_phoneAccessPokeTimer != null) {
    // Inside an open window: remember it; the window's own tick fires the one trailing poll.
    _phoneAccessPokePending = true;
    return false;
  }
  _phoneAccessPokeArmWindow();
  phoneAccessPoll();
  return true;
}

/** Open one coalesce window. Its tick fires a trailing poll iff a poke arrived while it was open. */
function _phoneAccessPokeArmWindow() {
  _phoneAccessPokePending = false;
  var id = _phoneAccessTimers.set(function tick() {
    _phoneAccessPokeTimer = null;
    if (_phoneAccessStopped || !_phoneAccessPokePending) return false;
    _phoneAccessPokePending = false;
    _phoneAccessPokeArmWindow();
    phoneAccessPoll();
    return true;
  }, PHONE_ACCESS_POKE_COALESCE_MS);
  _phoneAccessPokeTimer = id == null ? null : id; // expected: a realm with no timer never opens a window
  return _phoneAccessPokeTimer != null;
}

function _phoneAccessSchedule(delayMs) {
  if (_phoneAccessStopped || _phoneAccessTimer != null) return false;
  if (!phoneAccessPageVisible()) return false;
  var wait = Number(delayMs) > 0 ? Number(delayMs) : PHONE_ACCESS_POLL_MS;
  var id = _phoneAccessTimers.set(function tick() {
    _phoneAccessTimer = null;
    phoneAccessPoll();
  }, wait);
  if (id == null) return false;
  _phoneAccessTimer = id;
  return true;
}

/**
 * The next wait after a failed read — double the current one, capped. A hub restart is a
 * transport error on every open page, so this must never be
 * permanent; only a 401/403/404 (no such surface here) is.
 */
function _phoneAccessBackOff() {
  var next = _phoneAccessDelayMs * 2;
  if (!(next > _phoneAccessDelayMs)) next = PHONE_ACCESS_POLL_MAX_MS; // expected: a non-numeric seam
  _phoneAccessDelayMs = Math.min(PHONE_ACCESS_POLL_MAX_MS, Math.max(PHONE_ACCESS_POLL_MS, next));
  return _phoneAccessDelayMs;
}

/**
 * One poll: read the plan, then toast / repaint / schedule the next. A 401, 403, 404 stops everything
 * for the page's life, silently (a non-loopback viewer or an older server — no such surface here).
 * Every other failure, including a transport error, backs off and keeps polling; the last good
 * plan and the chip are left exactly as they were.
 */
function phoneAccessPoll() {
  if (_phoneAccessStopped) return Promise.resolve(false);
  return phoneAccessLoad().then(function (result) {
    var status = result ? (Number(result.status) || 0) : 0;
    if (result && PHONE_ACCESS_ABSENT_STATUSES.indexOf(status) !== -1) return phoneAccessStopForLife();
    if (!result || !result.ok) {
      _phoneAccessSchedule(_phoneAccessBackOff());
      return false;
    }
    _phoneAccessDelayMs = PHONE_ACCESS_POLL_MS;
    var plan = result.data && typeof result.data === 'object' ? result.data : {};
    _phoneAccessPlan = plan;
    phoneAccessConsiderToast(plan);
    phoneAccessRefreshCard(plan);
    phoneAccessRenderChip(plan);
    // The same read feeds the owner's need-you inbox — one item per pending request.
    phoneAccessSyncInbox(plan);
    _phoneAccessSchedule();
    return true;
  });
}

function phoneAccessStartPolling() {
  if (_phoneAccessStopped || _phoneAccessTimer != null) return false;
  if (!phoneAccessPageVisible()) return false;
  phoneAccessBindVisibility();
  return phoneAccessPoll().then(function () { return true; });
}

function phoneAccessOnVisibilityChange() {
  if (!phoneAccessPageVisible()) { phoneAccessStopPolling(); return false; }
  if (_phoneAccessStopped) return false;
  // Poll once the moment the page comes back, then keep the cadence.
  return phoneAccessPoll();
}

function phoneAccessBindVisibility() {
  if (_phoneAccessVisibilityBound) return false;
  _phoneAccessVisibilityBound = true;
  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', phoneAccessOnVisibilityChange);
  }
  return true;
}

// ── the toast (one toast per request, never twice) ─────────────────────────────────────
/**
 * The app's own toast (public/js/core/02-toast.js). It has no action-BUTTON API, so the toast itself
 * is the control: `opts.onClick` makes it `.interactive` (clickable) and opens the dialog. "Phone
 * pairing" is the toast's title, so the surface is visible above the sentence.
 */
function phoneAccessToast(request) {
  if (typeof toast !== 'function') return null;
  var message = phoneAccessRequestText(request);
  // The phone says "approve this code on your computer", so the owner often reaches the computer
  // after the request appeared: keep the toast up for the request's remaining life (pairing requests
  // live 10 minutes), never less than PHONE_ACCESS_TOAST_MS. Clicking it or its x dismisses it.
  var expiresAt = Number(request && request.expiresAt) || 0;
  var remaining = expiresAt ? expiresAt - Date.now() : 0;
  var duration = Math.max(PHONE_ACCESS_TOAST_MS, Math.min(10 * 60 * 1000, remaining));
  return toast(message, {
    type: 'info',
    title: 'Phone pairing',
    duration: duration,
    onClick: function () { phoneAccessOpenDialog(request); },
  });
}

/**
 * One toast per still-pending request that has not been toasted yet in this page.
 *
 * The toast is raised ONLY on the hub the owner is using.
 * The plan carries `attention: {raise, reason}` — computed on the hub from its own presence view. When
 * `attention.raise === false` (the owner is active on ANOTHER machine), this hub stays quiet: the chip,
 * the card and the inbox item still render (phoneAccessRenderChip / phoneAccessRefreshCard /
 * phoneAccessSyncInbox run off the same poll, unconditionally), so the request is never hidden.
 *
 * A request skipped because `raise === false` is deliberately NOT recorded in `_phoneAccessSeenRequests`.
 * That map is the "never toast twice" rule and it means "this request has been SHOWN here".
 * A request that was never shown (suppressed by attention) must stay unseen: if the owner later becomes
 * active on this hub — a later plan with `raise !== false` while the request is still pending — the loop
 * below finally records it and toasts it, exactly once. A plan with no `attention` field (an older hub)
 * is `raise !== false` and behaves exactly as before.
 */
function phoneAccessConsiderToast(plan) {
  var requests = (plan && Array.isArray(plan.pendingRequests)) ? plan.pendingRequests : [];
  var attention = plan && typeof plan.attention === 'object' && plan.attention ? plan.attention : null;
  var raise = !attention || attention.raise !== false;
  var raised = 0;
  for (var i = 0; i < requests.length; i += 1) {
    var request = requests[i];
    var id = String((request && request.requestId) || '');
    if (!id || _phoneAccessSeenRequests[id]) continue;
    // Suppressed here, not seen: leave it unmarked so a later raise:true on this hub toasts it once.
    if (!raise) continue;
    _phoneAccessSeenRequests[id] = true;
    phoneAccessToast(request);
    raised += 1;
  }
  return raised;
}

// ── the owner need-you inbox ─────────────────────────────────────────────────────────────
/**
 * The ONE sentence the inbox item carries — "Phone asks to pair on <box name> — code NNN NNN".
 * The box named is the HOLDER's (the machine that queued the request, its `machineName`), which is
 * the machine the owner is being asked to let a phone onto.
 */
function phoneAccessPairingText(request) {
  var row = request && typeof request === 'object' ? request : {};
  var name = String(row.machineName || '') || 'a machine';
  return 'Phone asks to pair on ' + name + ' — code ' + phoneAccessGroupCode(row.code);
}

/**
 * The plan's pending requests as items for the need-you inbox, ONE per request, in the generic
 * shape `owner-asks-inbox.js`'s `registerExternalAsks` takes (the inbox renders and escapes them, and
 * knows nothing about pairing). The id carries the holder as well as the request, so two machines
 * holding requests that happen to share a requestId stay two items, and the two halves the decision
 * needs (the holder's instanceId and the requestId) ride in `ref` — exactly the body.
 */
function phoneAccessPairingItems(plan) {
  var requests = (plan && Array.isArray(plan.pendingRequests)) ? plan.pendingRequests : [];
  var items = [];
  for (var i = 0; i < requests.length; i += 1) {
    var row = requests[i] && typeof requests[i] === 'object' ? requests[i] : {};
    var requestId = String(row.requestId || '');
    if (!requestId) continue;
    var instanceId = String(row.instanceId || '');
    items.push({
      id: 'phone-pairing:' + instanceId + ':' + requestId, /* machine-id-ok: the pending item's DOM/data key, never owner-facing text */
      kind: 'phone_pairing',
      label: 'Phone pairing',
      machine: instanceId,
      machineName: String(row.machineName || '') || phoneAccessMachineName(instanceId),
      text: phoneAccessPairingText(row),
      detail: '',
      createdAt: Number(row.createdAt) || 0,
      expiresAt: Number(row.expiresAt) || 0,
      ref: { requestId: requestId, instanceId: instanceId },
      actions: [
        { key: 'approve', label: 'Approve', primary: true },
        { key: 'reject', label: 'Reject' },
      ],
      run: phoneAccessPairingRun,
    });
  }
  return items;
}

/** The page's need-you inbox (public/js/core/owner-asks-inbox.js), when this page has one. */
function phoneAccessInbox() {
  if (typeof globalThis === 'undefined' || !globalThis) return null;
  var api = globalThis.CtmOwnerAsks;
  return api && typeof api.registerExternalAsks === 'function' ? api : null;
}

/**
 * Hand this plan's pending requests to the need-you inbox. The whole list is REPLACED on every
 * poll — that is what makes a request the owner has already decided (or one that has expired) disappear
 * on the next plan. Nothing here polls: this runs off the plan read above. A page with no inbox (an
 * older build) is not an error.
 */
function phoneAccessSyncInbox(plan) {
  var inbox = phoneAccessInbox();
  if (!inbox) return false;
  inbox.registerExternalAsks(PHONE_ACCESS_INBOX_SOURCE, phoneAccessPairingItems(plan));
  return true;
}

/**
 * The inbox's Approve/Reject — the SAME decision the dialog makes, on the ask's own request,
 * with the holder's instanceId. An approval from the inbox makes no reach grants (`include: []`,
 * the non-anchor body specs) and grants PHONE_ACCESS_INBOX_SCOPE. Answers the inbox's outcome
 * shape (`{ok|settled, text, type}`): never rejects.
 */
function phoneAccessPairingRun(ask, action) {
  var row = ask && typeof ask === 'object' ? ask : {};
  var ref = row.ref && typeof row.ref === 'object' ? row.ref : {};
  var reject = action === 'reject';
  var request = {
    requestId: String(ref.requestId || row.requestId || ''),
    instanceId: String(ref.instanceId || row.instanceId || row.machine || ''),
  };
  return phoneAccessDecideRequest(request, reject ? 'reject' : 'approve',
    reject ? {} : { include: [], scope: PHONE_ACCESS_INBOX_SCOPE })
    .then(function (result) { return phoneAccessPairingOutcome(reject, result); });
}

/**
 * What the inbox toasts for a pairing decision — never a raw code. An answer that lost the race
 * (the request was decided or expired elsewhere — a 404/409 here) is settled, so the item leaves too.
 */
function phoneAccessPairingOutcome(rejected, result) {
  var r = result && typeof result === 'object' ? result : {};
  var code = String(r.code || '');
  var status = Number(r.status) || 0;
  if (r.ok === true) return { ok: true, settled: true, text: rejected ? 'Pairing refused' : 'Phone paired', type: 'success' };
  if (code === 'already_decided' || code === 'request_not_found' || code === 'request_expired'
    || status === 404 || status === 409) {
    return { ok: false, settled: true, code: code, text: 'Already answered', type: 'info' };
  }
  return { ok: false, settled: false, code: code || 'fetch failed', text: "Couldn't reach that machine", type: 'error' };
}

// ── the card (Setup → Access) ────────────────────────────────────────────────────────────────────
/** The card's one line per machine, in words. */
function phoneAccessCardState(machine) {
  var row = machine && typeof machine === 'object' ? machine : {};
  var grant = row.grantToAnchor;
  // The machine the phone connects to is always on the phone: it is the phone's own computer.
  if (String(row.role || '') === 'anchor') return { state: 'anchor', words: 'The phone connects here' };
  if (grant && String(grant.state || '') === 'connected') return { state: 'connected', words: 'Shown on the phone' };
  if (grant) return { state: 'connecting', words: 'Connecting…' };
  if (String(row.channel || '') === 'none') return { state: 'none', words: 'Not shown — open its CTM to add it' };
  return { state: 'idle', words: 'Not shown' };
}

function phoneAccessCardHtml(plan) {
  var source = plan && typeof plan === 'object' ? plan : {};
  var anchor = source.anchor && typeof source.anchor === 'object' ? source.anchor : {};
  var urls = Array.isArray(anchor.publicUrls) ? anchor.publicUrls : [];
  var connect = (anchor.ready === true && anchor.name && urls.length)
    ? 'Your phone connects through ' + String(anchor.name) + ': ' + String(urls[0])
    : 'No machine has a public address yet.';
  var machines = Array.isArray(source.machines) ? source.machines : [];
  var rows = machines.map(function (machine) {
    var row = machine && typeof machine === 'object' ? machine : {};
    var state = phoneAccessCardState(row);
    return '<div class="mpc-grant" data-phone-access-machine="' + phoneAccessEsc(String(row.instanceId || '')) + '">'
      + '<b class="mpc-access-text">' + phoneAccessEsc(phoneAccessMachineLabel(row)) + '</b>'
      + '<span class="mpc-access-text" data-phone-access-state="' + phoneAccessEsc(state.state) + '">'
      + phoneAccessEsc(state.words) + '</span>'
      + '</div>';
  }).join('');
  if (!rows) rows = '<div class="machines-page-note">No machines yet.</div>';
  // A machine whose queue could not be read is LISTED, never silently absent — one dim
  // line per such machine, naming it, with the refusal code in its title. `.machines-page-note` is the
  // page's own dim note style (public/css/app.css:9639), so this adds no CSS of its own.
  // A machine we DID read before (`pairingReadSource: 'last_good'`) is NOT this row — the
  // 60 s outage no longer flips it to "Couldn't check"; its own last-good rows stay, dimly dated below.
  var unreachable = machines.filter(function (machine) {
    var row = machine && typeof machine === 'object' ? machine : {};
    return String(row.pairingRead || '') === 'unreachable' && String(row.pairingReadSource || '') !== 'last_good';
  }).map(function (machine) {
    var row = machine && typeof machine === 'object' ? machine : {};
    var name = String(row.name || row.displayName || '') || phoneAccessMachineName(row.instanceId); // A name, never the id
    return '<div class="machines-page-note" data-phone-access-unreachable="' + phoneAccessEsc(String(row.instanceId || '')) + '"'
      + ' title="' + phoneAccessEsc(String(row.pairingReadCode || '')) + '">'
      + phoneAccessEsc("Couldn't check " + name + ' for pairing requests') + '</div>';
  }).join('');
  // `stale` (the read did not settle inside the plan budget) or any `last_good` source is
  // a machine whose last-known rows are still shown — one dim, dated line instead of "Couldn't check".
  var stale = machines.filter(function (machine) {
    var row = machine && typeof machine === 'object' ? machine : {};
    return String(row.pairingRead || '') === 'stale' || String(row.pairingReadSource || '') === 'last_good';
  }).map(function (machine) {
    var row = machine && typeof machine === 'object' ? machine : {};
    var name = String(row.name || row.displayName || '') || phoneAccessMachineName(row.instanceId); // A name, never the id
    var asOf = Number(row.asOf) || 0;
    var note = name + ' — showing the last known pairing requests' + (asOf ? ' as of ' + phoneAccessClock(asOf) : '');
    return '<div class="machines-page-note" data-phone-access-stale="' + phoneAccessEsc(String(row.instanceId || '')) + '"'
      + ' title="' + phoneAccessEsc(String(row.pairingReadCode || 'last_good')) + '">'
      + phoneAccessEsc(note) + '</div>';
  }).join('');
  var requests = Array.isArray(source.pendingRequests) ? source.pendingRequests : [];
  var pending = requests.map(function (request) {
    var id = String((request && request.requestId) || '');
    return '<div class="mpc-pending" data-phone-access-request="' + phoneAccessEsc(id) + '">'
      + '<b class="mpc-access-text" style="white-space:nowrap">Code ' + phoneAccessEsc(phoneAccessGroupCode(request && request.code)) + '</b>'
      + '<span class="mpc-access-text">' + phoneAccessEsc(phoneAccessRequestText(request)) + '</span>'
      + '<button type="button" class="mpc-btn mpc-access-btn"'
      + ' onclick="phoneAccessReview(' + phoneAccessEsc(JSON.stringify(id)) + ')">Review</button>'
      + '</div>';
  }).join('');
  return '<div class="mpc-access-head"><b>Phone access</b></div>'
    + '<p class="phone-access-connect">' + phoneAccessEsc(connect) + '</p>'
    + '<div class="mpc-access-list">' + rows + stale + unreachable + pending + '</div>';
}

/**
 * `HH:MM:SS` local time for a "last known … as of" note. A missing or unparseable clock
 * renders '' (the caller then shows no timestamp) rather than `NaN:NaN:NaN` — a hostile or absent
 * `asOf` degrades to a datum, never markup.
 */
function phoneAccessClock(ms) {
  var date = new Date(Number(ms));
  if (isNaN(date.getTime())) return '';
  return ('0' + date.getHours()).slice(-2) + ':' + ('0' + date.getMinutes()).slice(-2) + ':' + ('0' + date.getSeconds()).slice(-2);
}

/**
 * Mount the card as the FIRST child of #setup-section-access (setup.js is size-frozen at 0
 * headroom, so the module does the insertion). Nothing is mounted until a plan has landed, which is
 * what makes a 403 origin "renders nothing" rather than "renders an empty card".
 */
function phoneAccessMountCard() {
  var section = phoneAccessEl('setup-section-access');
  if (!section) return null;
  if (_phoneAccessCard && _phoneAccessCard.parentNode === section) return _phoneAccessCard;
  if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null;
  var card = document.createElement('div');
  card.id = PHONE_ACCESS_CARD_ID;
  card.className = 'card';
  card.setAttribute('data-phone-access-card', '1');
  if (typeof section.insertBefore === 'function') section.insertBefore(card, section.firstChild || null);
  else if (typeof section.prepend === 'function') section.prepend(card);
  else section.appendChild(card);
  _phoneAccessCard = card;
  return card;
}

function phoneAccessRefreshCard(plan) {
  if (!plan) return false;
  var card = phoneAccessMountCard();
  if (!card) return false;
  card.innerHTML = phoneAccessCardHtml(plan);
  return true;
}

/**
 * setup.js switches sections by writing `style.display` on every `.setup-section` (its
 * `_setSetupActiveTab`). Nothing is dispatched, so the visibility hook is a MutationObserver on the
 * one node — no edit to setup.js. When the section becomes visible, repaint from the cached plan and
 * poll once if the timer is not already running.
 */
function phoneAccessOnAccessShown() {
  var section = phoneAccessEl('setup-section-access');
  if (!section) return false;
  if (section.style && String(section.style.display || '') === 'none') return false;
  phoneAccessRefreshCard(_phoneAccessPlan);
  if (!_phoneAccessStopped && _phoneAccessTimer == null) phoneAccessPoll();
  return true;
}

function phoneAccessBindSectionObserver() {
  if (_phoneAccessObserverBound) return false;
  if (typeof MutationObserver !== 'function') return false;
  var section = phoneAccessEl('setup-section-access');
  if (!section) return false;
  _phoneAccessObserverBound = true;
  try {
    _phoneAccessObserver = new MutationObserver(function () { phoneAccessOnAccessShown(); });
    _phoneAccessObserver.observe(section, { attributes: true, attributeFilter: ['style'] });
  } catch (error) {
    _phoneAccessObserver = null; // expected: a node the realm will not observe; polling still works
  }
  return true;
}

// ── the top-bar chip ───────────────────────────────────────────────────────────────────────
/** The top bar's right-hand group (public/index.html:235), or null on a page that has none. */
function phoneAccessTopbarRight() {
  if (typeof document === 'undefined' || !document) return null;
  if (typeof document.querySelector !== 'function') return null;
  return document.querySelector(PHONE_ACCESS_TOPBAR_RIGHT) || null;
}

/** The pending request the owner should be asked about first: the oldest, by createdAt. */
function phoneAccessOldestRequest(plan) {
  var requests = (plan && Array.isArray(plan.pendingRequests)) ? plan.pendingRequests : [];
  var oldest = null;
  for (var i = 0; i < requests.length; i += 1) {
    var row = requests[i];
    if (!row) continue;
    if (!oldest || Number(row.createdAt || 0) < Number(oldest.createdAt || 0)) oldest = row;
  }
  return oldest;
}

/** One pending names its machine; several are counted. */
function phoneAccessChipText(request, count) {
  if (Number(count) > 1) return '📱 ' + Number(count) + ' phones waiting';
  var name = String((request && request.machineName) || '') || 'a machine';
  return '📱 Phone waiting · ' + name;
}

function phoneAccessChipClick() {
  var oldest = phoneAccessOldestRequest(_phoneAccessPlan);
  if (!oldest) return null;
  return phoneAccessOpenDialog(oldest);
}

/**
 * One chip for as long as anything is pending — a badge on the page the owner keeps open, which
 * the one-shot toast is not (KDE 469429). Mounted by this module into `.topbar-right`, before
 * #desktop-owner-account, so public/index.html is not edited. Every server string goes in through
 * textContent / title, never innerHTML.
 */
function phoneAccessRenderChip(plan) {
  var requests = (plan && Array.isArray(plan.pendingRequests)) ? plan.pendingRequests : [];
  var chip = _phoneAccessChip || phoneAccessEl(PHONE_ACCESS_CHIP_ID);
  if (!requests.length) {
    if (chip && chip.parentNode && typeof chip.parentNode.removeChild === 'function') {
      chip.parentNode.removeChild(chip);
    }
    _phoneAccessChip = null;
    return false;
  }
  var host = phoneAccessTopbarRight();
  if (!host) return false; // a page with no top bar: nothing to mount into, and not an error
  if (!chip) {
    if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return false;
    chip = document.createElement('button');
    _phoneAccessChip = chip;
  }
  // Idempotent: a chip this module created, and one adopted from the document, end up identical.
  chip.id = PHONE_ACCESS_CHIP_ID;
  chip.className = 'topbar-util-btn';
  chip.type = 'button';
  chip.onclick = phoneAccessChipClick;
  var oldest = phoneAccessOldestRequest(plan);
  chip.textContent = phoneAccessChipText(oldest, requests.length);
  chip.title = phoneAccessRequestText(oldest);
  if (chip.parentNode !== host) {
    var account = phoneAccessEl(PHONE_ACCESS_OWNER_ACCOUNT_ID);
    if (account && account.parentNode === host && typeof host.insertBefore === 'function') host.insertBefore(chip, account);
    else if (typeof host.appendChild === 'function') host.appendChild(chip);
  }
  return true;
}

// ── the approval dialog ───────────────────────────────────────────────────────────────
/**
 * One checkbox per machine. The anchor is always included; a machine with no admin channel and a
 * machine already shown on the phone are checked/unchecked and disabled exactly as required.
 * Every one of them is a real choice the owner can read, never a silent omission.
 */
function phoneAccessDialogChoice(machine) {
  var row = machine && typeof machine === 'object' ? machine : {};
  if (String(row.role || '') === 'anchor') return { checked: true, disabled: true, caption: 'the phone connects here' };
  if (String(row.channel || '') === 'none') {
    return { checked: false, disabled: true, caption: 'open that computer\'s CTM to add it' };
  }
  var grant = row.grantToAnchor;
  if (grant && String(grant.state || '') === 'connected') return { checked: true, disabled: true, caption: 'already shown' };
  return { checked: true, disabled: false, caption: '' };
}

/** The sub-line: "Opened <host> · <device> · expires in N min", with empty parts left out. */
function phoneAccessDialogSubLine(request) {
  var row = request && typeof request === 'object' ? request : {};
  var parts = [];
  var host = phoneAccessOriginHost(row.origin);
  if (host) parts.push('Opened ' + host);
  var device = String(row.deviceHint || '');
  if (device) parts.push(device);
  var remaining = Number(row.expiresAt || 0) - Date.now();
  parts.push('expires in ' + Math.max(1, Math.ceil(remaining / 60000)) + ' min');
  return parts.join(' · ');
}

function phoneAccessDialogHtml(plan, request) {
  var source = plan && typeof plan === 'object' ? plan : {};
  var row = request && typeof request === 'object' ? request : {};
  var machines = Array.isArray(source.machines) ? source.machines : [];
  var code = phoneAccessGroupCode(row.code);
  // A request whose machine is NOT the anchor is decided on that machine alone — there is no
  // reach grant to make, so there is nothing to choose and no checkbox to offer.
  var isAnchorRequest = row.isAnchor !== false;
  var machineName = String(row.machineName || '') || 'a machine';
  var choices = machines.map(function (machine, index) {
    var machineRow = machine && typeof machine === 'object' ? machine : {};
    var choice = phoneAccessDialogChoice(machineRow);
    var id = PHONE_ACCESS_MACHINE_PREFIX + index;
    return '<label class="mpc-trust" data-phone-access-choice="' + phoneAccessEsc(String(machineRow.instanceId || '')) + '">'
      + '<input type="checkbox" id="' + id + '" data-instance-id="' + phoneAccessEsc(String(machineRow.instanceId || '')) + '"'
      + (choice.checked ? ' checked' : '') + (choice.disabled ? ' disabled' : '')
      + ' onchange="phoneAccessDialogUpdate()">'
      + '<span>' + phoneAccessEsc(phoneAccessMachineLabel(machineRow)) + '</span>'
      + (choice.caption ? '<span class="mpc-access-caption">' + phoneAccessEsc(choice.caption) + '</span>' : '')
      + '</label>';
  }).join('');
  var machinesBlock = isAnchorRequest
    ? '<div class="machine-modal-label">Machines</div>'
      + '<div class="mpc-reach-choices" role="group" aria-label="Machines">' + choices + '</div>'
    : '<p class="machine-modal-sub">The phone connects to ' + phoneAccessEsc(machineName) + ' directly.</p>';
  return '<div class="machine-modal" role="dialog" aria-modal="true" aria-labelledby="phone-access-title">'
    + '<h3 id="phone-access-title">Let this phone in: ' + phoneAccessEsc(machineName) + '</h3>'
    + '<p class="machine-modal-sub">' + phoneAccessEsc(phoneAccessDialogSubLine(row)) + '</p>'
    + '<p class="machine-modal-sub">Code on the phone: ' + phoneAccessEsc(code) + ' — check it matches.</p>'
    + '<div id="phone-access-form">'
    + machinesBlock
    + '<div class="machine-modal-label">What it may do</div>'
    + '<div class="mpc-reach-choices" role="radiogroup" aria-label="What it may do">'
    + '<label class="mpc-trust"><input type="radio" name="phone-access-scope" id="phone-access-scope-read"'
    + ' value="read" onchange="phoneAccessDialogUpdate()">View only</label>'
    + '<label class="mpc-trust"><input type="radio" name="phone-access-scope" id="phone-access-scope-drive"'
    + ' value="drive" onchange="phoneAccessDialogUpdate()">View and drive</label>'
    + '</div>'
    + '<p class="machine-modal-sub">View and drive lets the phone type into these machines\' sessions.</p>'
    + '</div>'
    + '<div id="phone-access-error" class="machine-modal-error" role="status" aria-live="polite"></div>'
    + '<div id="phone-access-results" class="phone-access-results" role="status" aria-live="polite" hidden></div>'
    + '<div class="machine-modal-actions">'
    + '<button type="button" class="mpc-btn" onclick="phoneAccessCloseDialog()">Close</button>'
    + '<button type="button" class="mpc-btn" id="phone-access-reject"'
    + ' onclick="phoneAccessReject()">Reject</button>'
    + '<button type="button" class="mpc-btn mpc-primary" id="phone-access-approve" disabled'
    + ' onclick="phoneAccessApprove()">Approve</button>'
    + '</div>'
    + '</div>';
}

function phoneAccessMountDialog(html) {
  if (typeof _machinesPageMountDialog === 'function') return _machinesPageMountDialog(html);
  if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null;
  var overlay = document.createElement('div');
  overlay.className = 'machine-modal-overlay';
  overlay.innerHTML = html;
  var host = document.body || document.documentElement;
  if (host && typeof host.appendChild === 'function') host.appendChild(overlay);
  return overlay;
}

function phoneAccessCloseDialog() {
  if (_phoneAccessDialog && _phoneAccessDialog.parentNode) {
    _phoneAccessDialog.parentNode.removeChild(_phoneAccessDialog);
  }
  _phoneAccessDialog = null;
  _phoneAccessPendingRequest = null;
  return true;
}

function phoneAccessOpenDialog(request) {
  var plan = _phoneAccessPlan || { machines: [] };
  var requests = Array.isArray(plan.pendingRequests) ? plan.pendingRequests : [];
  phoneAccessCloseDialog();
  _phoneAccessPendingRequest = request || requests[0] || null;
  _phoneAccessDialog = phoneAccessMountDialog(phoneAccessDialogHtml(plan, _phoneAccessPendingRequest));
  phoneAccessDialogUpdate();
  return _phoneAccessDialog;
}

/** The card's Review button: open the dialog for exactly that request. */
function phoneAccessReview(requestId) {
  var wanted = String(requestId || '');
  var requests = (_phoneAccessPlan && Array.isArray(_phoneAccessPlan.pendingRequests)) ? _phoneAccessPlan.pendingRequests : [];
  var found = null;
  for (var i = 0; i < requests.length; i += 1) {
    if (String((requests[i] && requests[i].requestId) || '') === wanted) { found = requests[i]; break; }
  }
  return phoneAccessOpenDialog(found || { requestId: wanted });
}

/** The chosen scope: '' until the owner picks one. There is NO preselection (the choice is the act). */
function phoneAccessChosenScope() {
  var drive = phoneAccessEl('phone-access-scope-drive');
  if (drive && drive.checked) return 'drive';
  var read = phoneAccessEl('phone-access-scope-read');
  if (read && read.checked) return 'read';
  return '';
}

function phoneAccessDialogNote(text) {
  var node = phoneAccessEl('phone-access-error');
  if (!node) return false;
  node.textContent = String(text || '');
  return true;
}

function phoneAccessDialogUpdate() {
  var approve = phoneAccessEl('phone-access-approve');
  var ready = !!phoneAccessChosenScope();
  if (approve) approve.disabled = !ready;
  return ready;
}

/**
 * The ids the approve call carries: every machine whose checkbox is ticked AND enabled. The anchor
 * and the already-shown machines are checked but disabled, so they are never in `include` — the
 * server approves the pairing request on the anchor itself and reports `already_granted` on its own.
 */
function phoneAccessChosenInclude() {
  var machines = (_phoneAccessPlan && Array.isArray(_phoneAccessPlan.machines)) ? _phoneAccessPlan.machines : [];
  var included = [];
  for (var i = 0; i < machines.length; i += 1) {
    var row = machines[i] && typeof machines[i] === 'object' ? machines[i] : {};
    var choice = phoneAccessDialogChoice(row);
    if (!choice.checked || choice.disabled) continue;
    var node = phoneAccessEl(PHONE_ACCESS_MACHINE_PREFIX + i);
    var checked = (node && typeof node.checked === 'boolean') ? node.checked : choice.checked;
    if (!checked) continue;
    included.push(String(row.instanceId || ''));
  }
  return included;
}

/** The results in words: one line per step the server reported. */
function phoneAccessResultLines(payload) {
  var results = (payload && Array.isArray(payload.results)) ? payload.results : [];
  return results.map(function (result) {
    var row = result && typeof result === 'object' ? result : {};
    var name = phoneAccessMachineName(row.instanceId);
    if (row.step === 'approve' && row.ok) return 'Phone approved';
    if (row.ok) return name + ': shown on the phone';
    if (String(row.code || '') === 'no_admin_channel') return name + ': open that computer\'s CTM to add it';
    return name + ': could not be added (' + String(row.code || 'failed') + ')';
  });
}

function phoneAccessRenderResults(payload) {
  var lines = phoneAccessResultLines(payload);
  var host = phoneAccessEl('phone-access-results');
  if (host) {
    host.innerHTML = lines.map(function (line) {
      return '<div class="mpc-access-text">' + phoneAccessEsc(line) + '</div>';
    }).join('');
    host.hidden = false;
  }
  var form = phoneAccessEl('phone-access-form');
  if (form) form.hidden = true;
  var approve = phoneAccessEl('phone-access-approve');
  if (approve) approve.hidden = true;
  return lines;
}

/**
 * The posted body of a decision: `requestId` always, `instanceId` whenever the request names
 * its machine. A request from an older server carries no instanceId, and that call is exactly
 * the one the anchor path has always made — so the key is left out rather than sent empty.
 */
function phoneAccessDecisionBody(request, fields) {
  var row = request && typeof request === 'object' ? request : {};
  var body = fields && typeof fields === 'object' ? fields : {};
  body.requestId = String(row.requestId || '');
  var instanceId = String(row.instanceId || '');
  if (instanceId) body.instanceId = instanceId;
  return body;
}

/**
 * ONE decision on ONE request, through the two routes the dialog has always posted to.
 * `fields` is the approve body beside the identity keys (`{include, scope}`); a reject carries none.
 * Every caller — the dialog below and the need-you inbox — goes through here, so the two surfaces
 * cannot drift apart in the body they send.
 *
 * @returns {Promise<{ok:boolean, status:number, code?:string, data?:object}>} never rejects
 */
function phoneAccessDecideRequest(request, decision, fields) {
  var row = request && typeof request === 'object' ? request : {};
  var requestId = String(row.requestId || '');
  if (!requestId) return Promise.resolve({ ok: false, status: 0, code: 'invalid_request' });
  var reject = decision === 'reject';
  var body = phoneAccessDecisionBody(row, reject ? {} : (fields || {}));
  var path = reject ? PHONE_ACCESS_REJECT_PATH : PHONE_ACCESS_APPROVE_PATH;
  return phoneAccessJson(path, { method: 'POST', body: body }).then(function (result) {
    if (!result || !result.ok) {
      return {
        ok: false,
        status: result ? (Number(result.status) || 0) : 0,
        code: result ? phoneAccessServerError(result.data, result.status) : 'fetch failed',
      };
    }
    return { ok: true, status: Number(result.status) || 200, data: result.data || {} };
  });
}

function phoneAccessApprove() {
  var request = _phoneAccessPendingRequest;
  var scope = phoneAccessChosenScope();
  if (!request || !String(request.requestId || '')) {
    phoneAccessDialogNote('This request is no longer available.');
    return Promise.resolve(false);
  }
  if (!scope) {
    phoneAccessDialogNote('Pick what it may do first.');
    return Promise.resolve(false);
  }
  // The anchor path keeps its reach grants (the ticked, enabled machines); a non-anchor target
  // has none to make, so `include` is empty.
  var isAnchorRequest = request.isAnchor !== false;
  var approve = phoneAccessEl('phone-access-approve');
  if (approve) approve.disabled = true;
  return phoneAccessDecideRequest(request, 'approve', {
    include: isAnchorRequest ? phoneAccessChosenInclude() : [],
    scope: scope,
  }).then(function (result) {
    if (!result.ok) {
      phoneAccessDialogNote(result.code || 'fetch failed');
      phoneAccessDialogUpdate();
      return false;
    }
    phoneAccessRenderResults(result.data || {});
    // The plan has changed on the server; refresh the card from a fresh read.
    phoneAccessPoll();
    return true;
  });
}

/**
 * Refuse the request on its own machine. There is nothing to choose and no scope — the box's own
 * `/api/auth/pairing-requests/:id/reject` closes the row, and the phone is left to expire. The
 * dialog closes on ok; a failure keeps it open with the server's own code, exactly as Approve does.
 */
function phoneAccessReject() {
  var request = _phoneAccessPendingRequest;
  if (!request || !String(request.requestId || '')) {
    phoneAccessDialogNote('This request is no longer available.');
    return Promise.resolve(false);
  }
  return phoneAccessDecideRequest(request, 'reject', {}).then(function (result) {
    if (!result.ok) {
      phoneAccessDialogNote(result.code || 'fetch failed');
      return false;
    }
    phoneAccessCloseDialog();
    // The plan has changed on the server; refresh the card (and the chip) from a fresh read.
    phoneAccessPoll();
    return true;
  });
}

function phoneAccessServerError(payload, status) {
  if (typeof machinesPageServerError === 'function') return machinesPageServerError(payload, status);
  if (payload && typeof payload === 'object') {
    if (payload.error) return String(payload.error);
    if (payload.code) return String(payload.code);
  }
  return 'HTTP ' + status;
}

// ── boot ─────────────────────────────────────────────────────────────────────────────────────────
/** Start the surface. Safe to call more than once. */
function phoneAccessInit() {
  if (_phoneAccessStopped) return false;
  phoneAccessBindVisibility();
  phoneAccessBindSectionObserver();
  if (!phoneAccessPageVisible()) return false;
  phoneAccessStartPolling();
  return true;
}

// The live page: start as soon as the module loads (index.html loads it at the end of the body, so
// #setup-section-access is already in the DOM). A DOM-less realm — the test harness — skips this.
if (typeof document !== 'undefined' && document && typeof setTimeout === 'function') {
  phoneAccessInit();
}

// The page's handle for the hub's `phone-access-changed` poke.
// public/js/ws/live-dispatch.js reads it (like `CtmOwnerAsks` / `CtmHubBridgeAccess`) and calls
// `onChanged()` when the frame arrives. Published unconditionally, so the dispatcher's read is a
// no-op rather than a TypeError in a realm with no live page.
if (typeof globalThis !== 'undefined' && globalThis) {
  globalThis.CtmPhoneAccess = { onChanged: phoneAccessOnChanged };
}
