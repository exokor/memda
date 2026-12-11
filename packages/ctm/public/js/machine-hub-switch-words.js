// public/js/machine-hub-switch-words.js — the coordinator-switch half of public/js/machine-hub-presenter.js,
// moved out VERBATIM.
// Same house pattern as public/js/machines-card-html.js: a flat classic script with no UMD wrapper.
//
// WHAT MOVED (byte-identical to the presenter's own block): the switch view the cards read
// (`machineHubSwitchViewOf`), the per-card action labels and the takeover call, the coordinator button
// and the progress line the target card renders, and the wait copy, chip, ETA, safety and
// elapsed-tail sentences.
//
// LOAD ORDER (both pages): machine-hub-presenter.js FIRST, then this file. In a browser every name
// below is therefore a global from the script just before this one, and in Node they are bound from its
// module right here. `var` (never a function declaration) is deliberate — a top-level `var` whose name
// the page already carries is a no-op, so the presenter's own globals survive this script unchanged.
//
// The surface object at the bottom uses the presenter's OWN key names, so the presenter's
// MACHINE_HUB_PRESENTER object is the same object it always was: under Node the presenter merges it
// back, and in a page this script adds its keys to the presenter's global. It renders no HTML into the
// page and fetches NOTHING; the view model's words are reached through the guarded globals below.

// Node only: the presenter's own helpers this block calls. Literal relative requires only (the public
// runtime closure guard refuses a nonliteral loader).
var machineHubSwitchWordsPresenter = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machineHubSwitchWordsPresenter = require('./machine-hub-presenter.js'); } catch (e) { machineHubSwitchWordsPresenter = null; /* expected: a bare harness without the presenter — callers degrade, never throw */ }
}
if (machineHubSwitchWordsPresenter) {
  var machineHubText = machineHubSwitchWordsPresenter.text;
  var machineHubIsRecord = machineHubSwitchWordsPresenter.isRecord;
  var machineHubEsc = machineHubSwitchWordsPresenter.escape;
  var machineHubNormalize = machineHubSwitchWordsPresenter.normalize;
  var machineHubReadiness = machineHubSwitchWordsPresenter.readiness;
}

/**
 * The switch view as the cards read it, or `null` when the feature is OFF or no switch runs.
 * `switchView === undefined` is the ONE "feature off" signal (the batch omits the key entirely); a
 * present-but-`null` `switchView` means "on, no switch running" — the two are never conflated.
 */
function machineHubSwitchViewOf(options) {
  var raw = options ? options.switchView : undefined;
  if (raw === undefined || !machineHubIsRecord(raw)) return null;
  var phase = machineHubText(raw.phase);
  return {
    present: true,
    active: phase !== 'done' && phase !== 'cancelled',
    phase: phase,
    switchId: machineHubText(raw.switchId),
    kind: machineHubText(raw.kind),
    targetId: machineHubText(raw.targetId),
    cancellable: raw.cancellable === true,
    // The progress line's WORDS are the view model's, and this view is what it is handed — so the
    // fields they read (remaining changes, eta, the member wait and the last problem) travel with it.
    progress: machineHubIsRecord(raw.progress) ? raw.progress : null,
    eta: machineHubIsRecord(raw.eta) ? raw.eta : null,
    pendingMembers: Array.isArray(raw.pendingMembers) ? raw.pendingMembers.map(machineHubText).filter(Boolean) : null,
    lastWait: machineHubIsRecord(raw.lastWait) ? raw.lastWait : null,
    lastError: machineHubIsRecord(raw.lastError) ? raw.lastError : null,
  };
}

/** The action labels for one card, with the EXACT state the action would move to. */
function machineHubActions(view, opts) {
  var hub = view || machineHubNormalize(null, {});
  var options = opts || {};
  var name = machineHubText(options.name) || 'this machine';
  var id = machineHubText(options.instanceId);
  var switchView = machineHubSwitchViewOf(options);
  // Only an ACTIVE switch is a coordinator move in flight; a finished one leaves the ordinary call
  // to action in place. `switchView === undefined` (no key) is the feature being OFF.
  var activeSwitch = !!(switchView && switchView.active);
  var coordinator = options.switchView !== undefined && machineHubIsRecord(options.coordinator) ? options.coordinator : null;
  var isCoordinator = !!(coordinator && machineHubText(coordinator.primaryId) && machineHubText(coordinator.primaryId) === id);
  // "Make access hub" / "Remove access hub" (the role toggle, RENAMED). A machine that IS
  // the coordinator cannot be demoted while it holds the job — the button stays in the DOM, inert.
  var roleVerb = (hub.enabled || isCoordinator) ? 'Remove access hub' : 'Make access hub';
  // The switch TARGET keeps no role button until the switch is done/cancelled.
  var roleHidden = !!(activeSwitch && switchView.targetId === id);
  var coordinatorVerb = null;
  var coordinatorKind = null;
  if (coordinator && !isCoordinator && !activeSwitch) {
    if (!coordinator.configured) {
      coordinatorKind = 'initial';
      coordinatorVerb = 'Make this the coordinator — ' + name;
    } else if (machineHubTakeoverEligible(options, coordinator)) {
      coordinatorKind = 'takeover';
      coordinatorVerb = 'Take over as coordinator — ' + name;
    } else {
      coordinatorKind = 'switch';
      // The parenthetical states whether the backup ALREADY holds the history, so it
      // may claim a copy only when that machine's own hub readiness is `ready`. While it is still
      // catching up, saying "already has a copy" contradicts the readiness the card shows beside it.
      var backupReady = typeof machineHubReadiness === 'function' && machineHubReadiness(hub, options).ready === true;
      coordinatorVerb = machineHubText(coordinator.backupId) === id
        ? 'Make coordinator — ' + name + (backupReady ? ' (already has a copy)' : ' (still copying history)')
        : 'Make coordinator — ' + name;
    }
  }
  return {
    roleVerb: roleHidden ? '' : roleVerb,
    roleHidden: roleHidden,
    roleTarget: hub.enabled ? 'box' : 'hub',
    historyVerb: 'History settings',
    targetName: name,
    canPromote: !isCoordinator,
    coordinatorVerb: coordinatorVerb,
    coordinatorKind: coordinatorKind,
    removeBlocked: isCoordinator,
    isCoordinator: isCoordinator,
  };
}

/**
 * Is "Take over" offered here: the primary has been unreachable for ≥ TAKEOVER_HINT_AFTER_MS. The
 * fields are the page's OWN rows — `health` ('reachable' | anything else) and `lastSeenAt` (ms epoch),
 * plus `options.now`; `coordinator.rows` is the batch's peer rows with THIS machine's row added.
 */
function machineHubTakeoverEligible(options, coordinator) {
  var hint = Number(options.takeoverHintAfterMs);
  var after = isFinite(hint) && hint > 0 ? hint : MACHINE_HUB_TAKEOVER_HINT_AFTER_MS;
  var primaryInstanceId = machineHubText(coordinator.primaryId);
  if (!primaryInstanceId) return false;
  // This machine IS the coordinator: "taking over from yourself" is only about a peer primary.
  if (primaryInstanceId === machineHubText(options.selfInstanceId)) return false;
  var rows = Array.isArray(coordinator.rows) ? coordinator.rows : [];
  var row = null;
  for (var i = 0; i < rows.length; i += 1) {
    if (machineHubText(rows[i] && rows[i].instanceId) === primaryInstanceId) { row = rows[i]; break; }
  }
  if (!row) return false;
  if (machineHubText(row.health) === 'reachable') return false;
  var seen = Number(row.lastSeenAt);
  var now = Number(options.now);
  if (!isFinite(seen) || !isFinite(now)) return true;
  return (now - seen) >= after;
}

/**
 * The coordinator call to action for one card (or ''). The button carries the target id, its
 * kind and — while a switch is active — no button at all (the target card shows the progress line + Cancel).
 */
function machineHubCoordinatorButtonHtml(actions, opts) {
  var a = actions || {};
  var options = opts || {};
  var id = machineHubText(options.instanceId);
  var switchView = machineHubSwitchViewOf(options);
  // An ACTIVE switch owns the whole role section: the target card gets Cancel, every other card
  // nothing. A finished/cancelled view is not active, so the ordinary buttons come back.
  if (switchView && switchView.active) {
    if (switchView.targetId !== id || switchView.cancellable !== true) return '';
    return '<button type="button" class="machine-hub-btn" data-machine-hub-action="coordinator-cancel" data-machine-hub-machine="' + machineHubEsc(id) + '">Cancel switch</button>';
  }
  if (!a.coordinatorVerb || !a.coordinatorKind) return '';
  return '<button type="button" class="machine-hub-btn machine-hub-coordinator" data-machine-hub-action="coordinator" data-machine-hub-machine="' + machineHubEsc(id) + '" data-coordinator-kind="' + machineHubEsc(a.coordinatorKind) + '">'
    + machineHubEsc(a.coordinatorVerb) + '</button>';
}

/** The fallback sentence for a view whose words are unavailable (no view model / no module in the realm). */
function machineHubSwitchFallbackText(view) {
  var phase = machineHubText(view && view.phase);
  if (phase === 'preparing') return 'Becoming coordinator · getting ready';
  if (phase === 'ready' || phase === 'fenced') return 'Becoming coordinator · finishing';
  if (phase === 'copying') return 'Becoming coordinator · estimating…';
  return 'Becoming coordinator';
}

/**
 * The switch progress line for the TARGET card (or '' on every other card / no switch).
 * The WORDS are the view model's own (`machinesSwitchProgressText`); this file escapes and
 * wraps them. A realm without the view model — or with it but without the coordinator module, which
 * is the one that owns the wording — degrades to the phase's plain sentence, never to a blank line.
 * The line also survives the switch itself: a DONE view still names the members that have to come back
 * online before the change is everywhere, which is otherwise said nowhere on the page.
 */
function machineHubSwitchLineHtml(view, opts) {
  var v = machineHubIsRecord(view) ? view : null;
  var options = opts || {};
  var id = machineHubText(options.instanceId);
  if (!v || machineHubText(v.targetId) !== id) return '';
  var pending = Array.isArray(v.pendingMembers) ? v.pendingMembers : null;
  if (!v.active && !(machineHubText(v.phase) === 'done' && pending && pending.length)) return '';
  var text = typeof machinesSwitchProgressText === 'function' ? machineHubText(machinesSwitchProgressText(v)) : '';
  if (!text) text = machineHubSwitchFallbackText(v);
  // The card carries the chip, counts and safety line from the SAME model the banner uses.
  var truth = typeof machinesSwitchTruthModel === 'function' ? machinesSwitchTruthModel(v) : null;
  var extra = '';
  if (truth) {
    if (truth.counts) extra += '<p class="machine-hub-line machine-hub-switch-counts" data-machine-hub-switch-counts>' + machineHubEsc(truth.counts) + '</p>';
    extra += '<p class="machine-hub-line machine-hub-switch-chip" data-machine-hub-switch-chip data-tone="' + machineHubEsc(truth.chip.tone) + '">' + machineHubEsc(truth.chip.text) + '</p>';
    if (truth.eta) extra += '<p class="machine-hub-line">' + machineHubEsc(truth.eta) + '</p>';
    extra += '<p class="machine-hub-note">' + machineHubEsc(truth.safety) + '</p>';
  }
  return '<p class="machine-hub-line machine-hub-switch" data-machine-hub-switch>' + machineHubEsc(text) + '</p>' + extra;
}

// ── The switch's wording.
/** The wait-reason copy: EVERY reason becomes a sentence; an unknown one is shown verbatim. */
function machineHubSwitchWaitCopy(reason, names) {
  var code = machineHubText(reason);
  if (!code) return '';
  var n = machineHubIsRecord(names) ? names : {};
  var target = machineHubText(n.target) || 'the new coordinator';
  var old = machineHubText(n.old) || 'the old coordinator';
  if (code === 'target_unreachable') return "Can't reach " + target + ' — waiting for it';
  if (code === 'old_unreachable') return "Can't reach " + old + ' — waiting for it';
  if (code === 'target_not_admitted_on_old') return old + " hasn't accepted " + target + ' yet';
  if (code === 'members_reaching_target') return 'Waiting for ' + (machineHubText(n.members) || 'the other machines') + ' to reach ' + target;
  if (code === 'draining') return 'Copying the last changes';
  if (code === 'derivation_cache' || code === 'home_brain_id_unknown') return 'Finishing memory hand-over';
  if (code === 'copying') return 'Copying';
  if (code === 'complete') return 'Done';
  if (code.indexOf('vectors_unavailable') === 0) {
    var which = machineHubText(code.slice(code.indexOf(':') + 1));
    if (which === 'brain') which = 'memory';
    if (which === 'conversation') which = 'session list';
    return which ? "Can't read " + which + ' progress' : "Can't read the copy progress";
  }
  return code;
}

/** The wait reason: the new field first, then `lastWait.reason` (an older server). */
function machineHubSwitchReason(view) {
  var v = machineHubIsRecord(view) ? view : {};
  if (v.waitReason) return machineHubText(v.waitReason);
  return machineHubIsRecord(v.lastWait) && v.lastWait.reason ? machineHubText(v.lastWait.reason) : '';
}

/** The state chip: "Copying" / "Waiting: …" (muted), "Stalled N min: …" (warn), "Problem: …"
 *  (bad) — a problem outranks a stall, and a stall outranks a plain wait. */
function machineHubSwitchChip(view, opts) {
  var v = machineHubIsRecord(view) ? view : {};
  var o = machineHubIsRecord(opts) ? opts : {};
  if (machineHubText(v.phase) === 'done') return { tone: 'muted', text: 'Done' };
  if (machineHubIsRecord(v.lastProblem)) {
    return { tone: 'bad', text: 'Problem: ' + (machineHubText(v.lastProblem.message) || machineHubText(v.lastProblem.code) || 'Something went wrong') };
  }
  var reason = machineHubSwitchWaitCopy(machineHubSwitchReason(v), o.names);
  var stalled = Number(v.stalledSinceMs);
  if (isFinite(stalled) && stalled > 0) {
    var now = Number(o.now);
    var mins = isFinite(now) && now > stalled ? Math.floor((now - stalled) / 60000) : 0;
    return { tone: 'warn', text: 'Stalled ' + mins + ' min: ' + (reason || 'the copy is not moving') };
  }
  return { tone: 'muted', text: reason ? 'Waiting: ' + reason : 'Copying' };
}

/** "about 12 min" from the GATING eta only (`gatingEta`, else the older `eta`), then history's own
 *  "history backfill about 20 min"; "estimating…" while the window is too short to know. */
function machineHubSwitchEtaText(view) {
  var v = machineHubIsRecord(view) ? view : {};
  function word(eta) {
    if (!machineHubIsRecord(eta)) return '';
    var ms = Number(eta.msRemaining);
    if (eta.estimating === true || !isFinite(ms) || ms < 0) return 'estimating…';
    var minutes = Math.round(ms / 60000);
    return minutes < 1 ? 'less than a minute' : (minutes === 1 ? 'about a minute' : 'about ' + minutes + ' min');
  }
  var gating = word(machineHubIsRecord(v.gatingEta) ? v.gatingEta : v.eta);
  var history = word(v.historyEta);
  if (gating && history) return gating + ' · history backfill ' + history;
  if (history) return 'history backfill ' + history;
  return gating || (machineHubText(v.phase) === 'done' ? '' : 'estimating…'); // no reading ⇒ estimating…
}

/** The switch is reversible until the pivot, and the UI now says so. */
function machineHubSwitchSafetyText(view, names) {
  var n = machineHubIsRecord(names) ? names : {};
  return 'Safe to leave running. Until step 3, Cancel puts everything back and nothing is lost. '
    + 'After step 3, ' + (machineHubText(n.target) || 'the new coordinator') + ' is the coordinator and '
    + (machineHubText(n.old) || 'the old coordinator') + ' keeps a copy.';
}

/** The elapsed tail the panel shows beside the reason ("stalled since 4 min ago"); '' when unknown. */
function machineHubSwitchSinceText(view, opts) {
  var stalled = Number(machineHubIsRecord(view) ? view.stalledSinceMs : 0);
  var now = Number(machineHubIsRecord(opts) ? opts.now : 0);
  if (!isFinite(stalled) || stalled <= 0 || !isFinite(now) || now <= stalled) return '';
  return 'stalled since ' + Math.floor((now - stalled) / 60000) + ' min ago';
}

// The switch words' own surface, under the presenter's OWN key names (public/js/machine-hub-presenter.js
// MACHINE_HUB_PRESENTER): the module's exports under Node, and the keys this script adds to that global
// object in a page — so `MACHINE_HUB_PRESENTER.actions` and friends read the same function in every realm.
var MACHINE_HUB_SWITCH_WORDS = {
  actions: machineHubActions,
  coordinatorButtonHtml: machineHubCoordinatorButtonHtml,
  switchLineHtml: machineHubSwitchLineHtml,
  takeoverEligible: machineHubTakeoverEligible,
  switchViewOf: machineHubSwitchViewOf,
  switchChip: machineHubSwitchChip,
  switchEtaText: machineHubSwitchEtaText,
  switchSafetyText: machineHubSwitchSafetyText,
};

if (typeof module === 'object' && module.exports) {
  module.exports = MACHINE_HUB_SWITCH_WORDS;
} else if (typeof MACHINE_HUB_PRESENTER === 'object' && MACHINE_HUB_PRESENTER) {
  // A classic-script page (or a vm realm): the presenter's own surface object takes these keys, exactly
  // as the Node merge in machine-hub-presenter.js does — one object, one set of names, both realms.
  Object.assign(MACHINE_HUB_PRESENTER, MACHINE_HUB_SWITCH_WORDS);
}
