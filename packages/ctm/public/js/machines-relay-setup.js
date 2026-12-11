// public/js/machines-relay-setup.js
//
// The desktop Machines page's half of the relay setup: a pool member's internet access is set up FROM the hub, with
// no shell on the member and no ssh. The card carries ONE control, "Turn on internet access"
// (`data-machine-relay-setup="<instanceId>"`, public/js/machines-card-html.js
// `machinesCardRelaySetupHtml`); this module is what makes it do something:
//
//   GET  /api/hub-bridge/members/<id>/relay-setup-state   → the member's own setup state
//   POST /api/hub-bridge/members/<id>/relay-setup         → ONE dispatch; the MEMBER runs relaySetup()
//
// The hub only dispatches: it writes no relay file, holds no invitation after the frame is sent, and
// runs no client. The invitation is asked for ONLY when the member's own state says it is not
// enrolled yet, and the response's `steps[]` / `failure.fix` are what the card then shows.
//
// WHY A SEPARATE FILE, AND HOW IT HOOKS THE PAGE. public/js/app/machines-page.js is size-frozen
// (lint/file-size-freeze.json), so this module attaches to the ONE render entry point the page already
// has instead of growing it: `renderMachinesPage` is a top-level function declaration, i.e. a property
// of this realm's global object, and the page's own internal calls resolve through that same property.
// Wrapping it (see `machinesRelaySetupInstall`) means every paint — the first load, the 60 s poll, an
// action — reaches this module, and the page file is not touched at all.
//
// THE PAGE REBUILDS ITS ROW OBJECTS ON EVERY POLL, so the state this module reads is cached by instance
// id and re-applied to whatever row objects exist at paint time. One read per member per page open
// (bounded: `read[id]` is set the moment a read starts) plus one write per click; nothing here polls.
//
// Plain classic script, loaded by public/index.html immediately after js/app/machines-page.js: top-level
// statements are function declarations and literal `var`s, and it is deliberately NOT strict mode (the
// same shape as its neighbour js/app/machines-reach.js). Every server string goes through the page's own
// escape helper; nothing here builds HTML from an unescaped value.

// Every status a step may carry (one-step-setup.js STEP_STATUSES).
var MACHINES_RELAY_STEP_STATUSES = Object.freeze(['done', 'pending', 'skipped', 'failed']);
// The states that mean "this machine already has an enrollment" — an invitation is asked for only
// outside this set. `unknown` is deliberately NOT in it: a state the page could not read must not
// silently skip the invitation, or the request would come back `relay_not_enrolled` with nothing the
// user could do about it.
var MACHINES_RELAY_ENROLLED_STATES = Object.freeze([
  'enrolled', 'enrolled_client_only', 'policy_off', 'policy_on', 'service_installed',
  'service_running', 'ready',
]);
// The codes the HUB ITSELF answers with (lib/relay-setup-op.js + lib/api/hub-bridge.js): the member's
// own refusals travel with the member's fix text, so only these need a client-side line. The plugin's
// table (`plugins/relay/src/setup-fixes.js`) is the member-side truth and is not duplicated here.
var MACHINES_RELAY_HUB_FIXES = Object.freeze({
  machine_unknown: 'No machine in your pool matches that name. Refresh the Machines page and pick the machine again.',
  machine_unreachable: 'That machine could not be reached, so nothing was changed. Check that it is online, then try again.',
  relay_unsupported: 'That machine\'s Memda has no relay route, so it cannot be set up from here. Update Memda on that machine, then try again.',
  relay_setup_timeout: 'That machine did not answer in time, so nothing was confirmed. Try again, and check that the machine is online.',
  relay_setup_unavailable: 'That machine has no relay setup route (its Memda is too old). Update Memda on that machine, then try again.',
  relay_setup_failed: 'The relay setup on that machine failed unexpectedly. Try again; if it keeps failing, read that machine\'s log.',
  bad_request: 'The request was incomplete, so nothing was changed. Reload the page and try again.',
});
var MACHINES_RELAY_HUB_FIX_FALLBACK = 'The machine did not say why it failed. Try again; if it keeps failing, read that machine\'s log.';

// ── state ────────────────────────────────────────────────────────────────────────────────────────
// `rows` is the cache the card renders from: instance id -> {state, steps[], failure, revision}.
// `read` is the bound: an id is in it from the moment its one read for this page open starts.
var _machinesRelaySetupState = {
  rows: Object.create(null),
  read: Object.create(null),
  inflight: Object.create(null),
  rendering: false,
  bound: null,
};

// ── the page's own seams (a bare realm degrades, it never throws) ─────────────────────────────────
function machinesRelaySetupIsRecord(value) {
  if (typeof machinesVmIsRecord === 'function') return machinesVmIsRecord(value);
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Display text: the view model's own reader when the page carries it, else a bounded string. */
function machinesRelaySetupText(value) {
  if (typeof machinesVmText === 'function') return machinesVmText(value);
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

/** The page's escape helper (machines-page.js `mEsc`); a realm without it escapes on its own. */
function machinesRelaySetupEsc(value) {
  if (typeof mEsc === 'function') return mEsc(value);
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The page's JSON adapter (`{ok, status, data}`); a transport failure resolves to a failed read. */
function machinesRelaySetupJson(path, options) {
  if (typeof machinesPageJson !== 'function') return Promise.resolve(null);
  try {
    return Promise.resolve(machinesPageJson(path, options)).catch(function () { return null; });
  } catch (error) {
    return Promise.resolve(null);
  }
}

function machinesRelaySetupUrl(path) {
  return typeof machinesPageUrl === 'function' ? machinesPageUrl(path) : path;
}

/**
 * The member rows this module may act on: the page's own list, minus this machine (a self card is not
 * dispatched to, and the hub refuses its own outbound-only identity anyway).
 */
function machinesRelaySetupMembers() {
  var state = (typeof _machinesPageState !== 'undefined' && _machinesPageState) ? _machinesPageState : null;
  var rows = (state && Array.isArray(state.machines)) ? state.machines : [];
  var selfId = String((state && state.selfInstanceId) || '');
  return rows.filter(function (row) {
    if (!machinesRelaySetupIsRecord(row)) return false;
    var id = machinesRelaySetupText(row.instanceId);
    if (!id) return false;
    return id !== selfId;
  });
}

function machinesRelaySetupRowFor(instanceId) {
  var id = String(instanceId || '');
  if (!id) return null;
  var rows = machinesRelaySetupMembers();
  for (var i = 0; i < rows.length; i += 1) {
    if (machinesRelaySetupText(rows[i].instanceId) === id) return rows[i];
  }
  return null;
}

// ── response → the card's row ──────────────────────────────────────────────────────
/**
 * A step is success ONLY when the box measured it `done`.
 *
 * This is the ONE place a status is read, and it never promotes one: a step with no status at all is
 * `pending` (to do), an unknown status keeps its own name verbatim (the card prints what was measured
 * rather than rounding it up), and `skipped` stays `skipped`. Nothing here turns "was not
 * measured" into "done".
 */
function machinesRelaySetupSteps(raw) {
  var list = Array.isArray(raw) ? raw : [];
  var out = [];
  for (var i = 0; i < list.length; i += 1) {
    var step = list[i];
    if (!machinesRelaySetupIsRecord(step)) continue;
    var id = machinesRelaySetupText(step.id);
    if (!id) continue;
    var status = machinesRelaySetupText(step.status);
    if (MACHINES_RELAY_STEP_STATUSES.indexOf(status) === -1) status = status || 'pending';
    out.push({
      id: id,
      status: status,
      detail: machinesRelaySetupText(step.detail) || null,
    });
  }
  return out;
}

/** The member's policy revision as the card row carries it (`POST /setup` needs it with an invitation). */
function machinesRelaySetupRevision(body) {
  var policy = machinesRelaySetupIsRecord(body && body.policy) ? body.policy : null;
  var revision = policy ? policy.revision : null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  return revision;
}

/** The hub's own refusal codes' fix lines; the member's own `fix` is preferred when it sent one. */
function machinesRelaySetupHubFix(code) {
  var key = String(code || '');
  return Object.prototype.hasOwnProperty.call(MACHINES_RELAY_HUB_FIXES, key)
    ? MACHINES_RELAY_HUB_FIXES[key]
    : MACHINES_RELAY_HUB_FIX_FALLBACK;
}

/**
 * The setup body as the card's `relay` row: `{state, steps[], failure, revision}`.
 *
 * Both shapes the hub can forward are handled by their own marker, because they are different facts:
 *   * `{ok:true, state, steps[], policy}` — the member answered;
 *   * `{ok:false, code, message, fix, state, steps[]}` — the MEMBER refused (its own plain-words fix is
 *     carried through untouched);
 *   * `{ok:false, error:{code, message}}` — the HUB refused to dispatch (fix from the map above);
 *   * `null` (no answer at all / a non-2xx transport) — nothing was measured, so `unknown`.
 */
function machinesRelaySetupRowFromResponse(payload, status) {
  var body = machinesRelaySetupIsRecord(payload) ? payload : null;
  var steps = machinesRelaySetupSteps(body && body.steps);
  if (!body) {
    return {
      state: 'unknown',
      steps: steps,
      revision: null,
      failure: {
        code: 'relay_setup_unavailable',
        message: 'That machine did not answer' + (status ? ' (' + String(status) + ')' : '') + '.',
        fix: machinesRelaySetupHubFix('relay_setup_unavailable'),
      },
    };
  }
  if (body.ok === false) {
    var nested = machinesRelaySetupIsRecord(body.error) ? body.error : null;
    var code = machinesRelaySetupText(body.code) || machinesRelaySetupText(nested && nested.code) || 'relay_setup_failed';
    var message = machinesRelaySetupText(body.message) || machinesRelaySetupText(nested && nested.message);
    var fix = machinesRelaySetupText(body.fix) || machinesRelaySetupHubFix(code);
    return {
      state: machinesRelaySetupText(body.state) || 'unknown',
      steps: steps,
      revision: machinesRelaySetupRevision(body),
      failure: { code: code, message: message, fix: fix },
    };
  }
  return {
    state: machinesRelaySetupText(body.state) || 'unknown',
    steps: steps,
    revision: machinesRelaySetupRevision(body),
    failure: null,
  };
}

/** true when an invitation must be asked for: this member's own state is not an enrolled one. */
function machinesRelaySetupNeedsInvite(state) {
  return MACHINES_RELAY_ENROLLED_STATES.indexOf(String(state || '')) === -1;
}

// ── cache → the page's rows ──────────────────────────────────────────────────────────────────────
/**
 * Put `relay` in the cache for `id` and on whatever row object currently carries it. The page replaces
 * its row objects on every poll, which is why the cache is keyed by id and re-applied at paint time
 * (`machinesRelaySetupApplyCached`), never held on the object alone.
 */
function machinesRelaySetupStore(instanceId, relay) {
  var id = String(instanceId || '');
  if (!id || !machinesRelaySetupIsRecord(relay)) return false;
  var previous = _machinesRelaySetupState.rows[id];
  if (relay.revision == null && previous && previous.revision != null) relay.revision = previous.revision;
  _machinesRelaySetupState.rows[id] = relay;
  var row = machinesRelaySetupRowFor(id);
  if (row) row.relay = relay;
  return true;
}

/** Merge everything already read onto the page's current rows; true when a row changed. */
function machinesRelaySetupApplyCached() {
  var changed = false;
  var rows = machinesRelaySetupMembers();
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i];
    var id = machinesRelaySetupText(row.instanceId);
    var cached = _machinesRelaySetupState.rows[id];
    if (cached && row.relay !== cached) { row.relay = cached; changed = true; }
  }
  return changed;
}

// ── reads and writes ─────────────────────────────────────────────────────────────────────────────
function machinesRelaySetupStatePath(instanceId) {
  return '/api/hub-bridge/members/' + encodeURIComponent(String(instanceId)) + '/relay-setup-state';
}

function machinesRelaySetupPath(instanceId) {
  return '/api/hub-bridge/members/' + encodeURIComponent(String(instanceId)) + '/relay-setup';
}

function machinesRelaySetupReport(text, code) {
  // The page's own toast helper already forwards to the global one and carries the code in `data-code`
  // (A code never becomes visible text); a realm without it falls back to the global.
  if (typeof machinesPageToast === 'function') return machinesPageToast(text, code);
  if (typeof toast === 'function') toast(text);
  return text;
}

/**
 * ONE read of the member's own state, at most one per member per page open (the caller is
 * `machinesRelaySetupAfterRender`, which records `read[id]` before calling this).
 */
function machinesRelaySetupRead(instanceId) {
  var id = String(instanceId || '');
  if (!id) return Promise.resolve(false);
  _machinesRelaySetupState.read[id] = true;
  if (_machinesRelaySetupState.inflight[id]) return _machinesRelaySetupState.inflight[id];
  var pending = machinesRelaySetupJson(machinesRelaySetupUrl(machinesRelaySetupStatePath(id)))
    .then(function (result) {
      delete _machinesRelaySetupState.inflight[id];
      // No answer at all, or a 404: an older hub with no such route is not an error the user should
      // see, and the card simply keeps showing nothing for this member (no control is rendered).
      if (!result || Number(result.status) === 404) return false;
      machinesRelaySetupStore(id, machinesRelaySetupRowFromResponse(result.data, result.status));
      machinesRelaySetupRender();
      return true;
    });
  _machinesRelaySetupState.inflight[id] = pending;
  return pending;
}

/**
 * One click, one request. The invitation is asked for ONLY when the member's own state says
 * it is not enrolled yet; cancelling the prompt sends nothing. The response (the member's setup body,
 * refusal included) is what the card is re-rendered from.
 */
function machinesRelaySetupRun(instanceId) {
  var id = String(instanceId || '');
  if (!id) return Promise.resolve(false);
  var row = machinesRelaySetupRowFor(id);
  var relay = (row && machinesRelaySetupIsRecord(row.relay)) ? row.relay : null;
  var state = relay ? machinesRelaySetupText(relay.state) : '';
  var body = {};
  if (machinesRelaySetupNeedsInvite(state)) {
    var invite = machinesRelaySetupAskInvite(state);
    if (!invite) return Promise.resolve(false);
    body.invite = invite;
  }
  // The revision the member's own state was read at, so a policy that moved meanwhile is a
  // named conflict instead of a silent write. Only sent when the read produced a whole number.
  if (relay && typeof relay.revision === 'number' && Number.isSafeInteger(relay.revision) && relay.revision >= 0) {
    body.revision = relay.revision;
  }
  return machinesRelaySetupJson(machinesRelaySetupUrl(machinesRelaySetupPath(id)), { method: 'POST', body: body })
    .then(function (result) {
      // The write is the second read the brief allows: whatever came back replaces the cached row. A
      // request that produced NO answer is not silent here the way a read is — the operator pressed a
      // button, so it says nothing was confirmed (`relay_setup_unavailable`'s row).
      machinesRelaySetupStore(id, machinesRelaySetupRowFromResponse(result && result.data, result && result.status));
      var current = _machinesRelaySetupState.rows[id];
      if (current && current.failure && current.failure.fix) {
        machinesRelaySetupReport(current.failure.message || 'Internet access could not be turned on', current.failure.code);
      }
      machinesRelaySetupRender();
      return true;
    });
}

/** The invitation prompt, as the operator's own input. Cancel/empty = nothing is sent. */
function machinesRelaySetupAskInvite(state) {
  var message = state === 'not_enrolled' || state === 'unknown'
    ? 'Paste the invitation for this machine (from whoever runs your relay):'
    : 'Paste the invitation for this machine:';
  var promptFn = typeof prompt === 'function' ? prompt : null;
  if (!promptFn) return '';
  var answer = promptFn(message);
  return typeof answer === 'string' ? answer.trim() : '';
}

// ── paint ────────────────────────────────────────────────────────────────────────────────────────
/** Paint through the page's own render entry, guarded so this module's merge cannot recurse. */
function machinesRelaySetupRender() {
  var inner = _machinesRelaySetupInnerRender;
  if (typeof inner !== 'function') return false;
  _machinesRelaySetupState.rendering = true;
  try {
    inner();
  } finally {
    _machinesRelaySetupState.rendering = false;
  }
  return true;
}

/**
 * The per-paint pass: bind the delegated click handler once, merge what this page already read, and —
 * on the FIRST paint that carries a member row — start that member's one bounded read.
 *
 * The re-render is what makes a cache hit visible: the page painted its cards BEFORE this ran (this is
 * the post-render hook), so a row that just gained `relay` needs one more paint. The guard is the cache
 * itself — the second pass finds `row.relay === cached` and stops.
 */
function machinesRelaySetupAfterRender() {
  if (_machinesRelaySetupState.rendering) return false;
  machinesRelaySetupBind();
  var changed = machinesRelaySetupApplyCached();
  var rows = machinesRelaySetupMembers();
  var started = 0;
  for (var i = 0; i < rows.length; i += 1) {
    var id = machinesRelaySetupText(rows[i].instanceId);
    if (!id) continue;
    if (_machinesRelaySetupState.rows[id]) continue;
    if (_machinesRelaySetupState.read[id]) continue;
    machinesRelaySetupRead(id);
    started += 1;
  }
  if (changed) machinesRelaySetupRender();
  return started > 0 || changed;
}

/** The delegated click: ONE listener on the panel, so a re-render never stacks handlers. */
function machinesRelaySetupBind() {
  var panel = (typeof document !== 'undefined' && document && typeof document.getElementById === 'function')
    ? document.getElementById('machines-panel')
    : null;
  if (!panel || typeof panel.addEventListener !== 'function') return false;
  if (_machinesRelaySetupState.bound === panel) return true;
  panel.addEventListener('click', machinesRelaySetupClick);
  _machinesRelaySetupState.bound = panel;
  return true;
}

/** The card's control carries the member's instance id; anything else is not ours. */
function machinesRelaySetupNodeFromEvent(event) {
  var target = event && event.target;
  if (!target) return null;
  if (typeof target.closest === 'function') return target.closest('[data-machine-relay-setup]');
  var node = target;
  while (node && typeof node.getAttribute === 'function') {
    if (node.getAttribute('data-machine-relay-setup') != null) return node;
    node = node.parentNode || null;
  }
  return null;
}

function machinesRelaySetupClick(event) {
  var node = machinesRelaySetupNodeFromEvent(event);
  if (!node) return false;
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  var id = typeof node.getAttribute === 'function' ? String(node.getAttribute('data-machine-relay-setup') || '') : '';
  if (!id) return false;
  machinesRelaySetupRun(id);
  return true;
}

// ── install ──────────────────────────────────────────────────────────────────────────────────────
// The page's render entry point, captured at load time (this file is loaded immediately after
// machines-page.js). A realm without it (a unit harness that loaded only this file) leaves the module
// inert rather than throwing.
var _machinesRelaySetupInnerRender = (typeof renderMachinesPage === 'function') ? renderMachinesPage : null;

function machinesRelaySetupPaint() {
  // What was already read goes on BEFORE the paint, so a poll re-render never flashes the control away…
  machinesRelaySetupApplyCached();
  var painted = _machinesRelaySetupInnerRender.apply(this, arguments);
  // …and the pass after it starts the one read a member gets per page open.
  machinesRelaySetupAfterRender();
  return painted;
}

if (_machinesRelaySetupInnerRender && typeof globalThis !== 'undefined') {
  globalThis.renderMachinesPage = machinesRelaySetupPaint;
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    MACHINES_RELAY_STEP_STATUSES: MACHINES_RELAY_STEP_STATUSES,
    MACHINES_RELAY_ENROLLED_STATES: MACHINES_RELAY_ENROLLED_STATES,
    MACHINES_RELAY_HUB_FIXES: MACHINES_RELAY_HUB_FIXES,
    machinesRelaySetupRowFromResponse: machinesRelaySetupRowFromResponse,
    machinesRelaySetupSteps: machinesRelaySetupSteps,
    machinesRelaySetupNeedsInvite: machinesRelaySetupNeedsInvite,
    machinesRelaySetupRun: machinesRelaySetupRun,
    machinesRelaySetupAfterRender: machinesRelaySetupAfterRender,
    machinesRelaySetupClick: machinesRelaySetupClick,
  };
}
