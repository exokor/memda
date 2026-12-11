// public/js/machines-switch-view.js — the coordinator-switch half of public/js/machines-view-model.js,
// moved out VERBATIM.
// Same house pattern as public/js/machines-card-html.js: a flat classic script, no UMD wrapper, no DOM,
// no clock, no fetch — pure facts in, sentences and HTML out.
//
// WHAT MOVED (byte-identical to the view model's own block): the switch delegation into
// public/js/fleet-settings-view.js's COORDINATOR_SWITCH_CONTROLS, and the switch's own truth surface —
// steps, counts, the inline panel's HTML, the poll plan, the members-reach row, and the coordinator id
// pair those sentences resolve their names from.
//
// LOAD ORDER (both pages, and this file's own Node require): machines-view-model.js FIRST, then this
// file, then machines-card-html.js. So in a browser every name below is a global from the script just
// before this one, and in Node they are bound from its module right here. `var` (never a function
// declaration) is deliberate: a top-level `var` whose name the page already carries is a no-op, so the
// view model's own globals survive this script exactly as machines-card-html.js leaves them.
//
// The surface object at the bottom is what a Node `require` sees; the view model merges it back into
// its own exports, and the two classic-script pages get the same names as THIS file's globals.

// Node only: the view model's own helpers this block calls. Literal relative requires only (the public
// runtime closure guard refuses a nonliteral loader).
var machinesSwitchViewVm = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machinesSwitchViewVm = require('./machines-view-model.js'); } catch (e) { machinesSwitchViewVm = null; /* expected: a bare harness without the view model — callers degrade, never throw */ }
}
if (machinesSwitchViewVm) {
  var machinesVmRoot = machinesSwitchViewVm.machinesVmGlobal();
  var machinesVmIsRecord = machinesSwitchViewVm.machinesVmIsRecord;
  var machinesVmText = machinesSwitchViewVm.machinesVmText;
  var machinesVmNum = machinesSwitchViewVm.machinesVmNum;
  var machinesVmEscape = machinesSwitchViewVm.machinesVmEscape;
  var machinesErrorText = machinesSwitchViewVm.machinesErrorText;
  var machinesVmNameForId = machinesSwitchViewVm.machinesVmNameForId;
  var machinesVmRowName = machinesSwitchViewVm.machinesVmRowName; // The sync sentences' own display names
  var machinesVmHubPresenter = machinesSwitchViewVm.machinesVmHubPresenter;
  var machinesVmSelfHub = machinesSwitchViewVm.machinesVmSelfHub;
}

// ── The coordinator switch, as the view model reads it ─────────────────────────────────────
// Every switch rule lives in public/js/coordinator-switch-controls.js, which both pages load FIRST;
// these reach it through that guarded global and degrade without it, never throw.
function machinesSwitchControls() { return machinesVmRoot && machinesVmRoot.COORDINATOR_SWITCH_CONTROLS ? machinesVmRoot.COORDINATOR_SWITCH_CONTROLS : null; }
function machinesSwitchView(facts) { var m = machinesSwitchControls(); return m ? m.coordinatorSwitchView(facts) : null; }
function machinesCoordinator(facts) { var m = machinesSwitchControls(); return m ? m.coordinatorInfo(facts) : null; }
function machinesSwitchProgressText(view) { var m = machinesSwitchControls(); return m ? m.coordinatorSwitchProgressText(view || {}, machinesErrorText) : ''; }
function machinesSwitchFleetStatus(facts) {
  var m = machinesSwitchControls();
  var view = machinesSwitchView(facts);
  if (!view || !view.active) return null;
  var base = m ? m.coordinatorSwitchFleetStatus(facts, machinesVmNameForId, machinesErrorText) : null;
  var truth = machinesVmSwitchTruth(facts);
  return {
    state: 'FS-8',
    tone: truth.chip.tone, // The bar's tone IS the state chip's — a stalled copy is a warn.

    sentence: (base && base.sentence) || 'Switching coordinator to ' + machinesVmNameForId(view.targetId, facts),
    explain: (base && base.explain) || truth.stepText,
    line: truth.stepText,
    counts: truth.counts,
    chip: truth.chip,
    eta: truth.eta,
    safety: truth.safety,
    action: { id: 'show-switch', label: 'Show progress' },
  };
}
function machinesSwitchHighlightTarget(facts) { var m = machinesSwitchControls(); return m ? m.coordinatorSwitchHighlightTarget(facts) : ''; }

// ── The coordinator switch's wording.
// Pure; `view.steps` wins when sent, else phase + progress.domains + eta.
var MACHINES_VM_SWITCH_STEP_DEFS = Object.freeze([
  Object.freeze({ n: 1, id: 'memory', label: 'Copy memory' }),
  Object.freeze({ n: 2, id: 'sessions', label: 'Copy session list' }),
  Object.freeze({ n: 3, id: 'switch', label: 'Switch over' }),
  Object.freeze({ n: 4, id: 'history', label: 'History backfill (background)' }),
]);
var MACHINES_VM_SWITCH_STEP_STATES = ['done', 'active', 'waiting', 'pending', 'background'];
var MACHINES_VM_SWITCH_GATING_STEPS = 3;   // step 4 runs after the switch, in the background
var MACHINES_VM_SWITCH_POLL_MS = 15000;    // The cadence a live switch needs, not the page's 60 s
/** One domain's remaining count: a RECORD on the new server, a domains-with-work count on the old. */
function machinesVmSwitchDomainRemaining(view, id) {
  var d = machinesVmIsRecord(view && view.progress) && machinesVmIsRecord(view.progress.domains) ? view.progress.domains : null;
  if (!d) return null;
  var v = Number(d[id === 'memory' ? 'brain' : (id === 'sessions' ? 'conversation' : 'history')]);
  return isFinite(v) ? Math.max(0, Math.floor(v)) : null;
}
/** The four steps with their state and remaining count: `view.steps` wins, else phase + domains. */
function machinesVmSwitchSteps(view) {
  var v = machinesVmIsRecord(view) ? view : {};
  var given = {};
  if (Array.isArray(v.steps)) v.steps.forEach(function (s) { if (machinesVmIsRecord(s)) given[machinesVmText(s.id)] = s; });
  var phase = machinesVmText(v.phase);
  var done = phase === 'done';
  var switched = phase === 'ready' || phase === 'fenced' || done;
  return MACHINES_VM_SWITCH_STEP_DEFS.map(function (def) {
    var row = given[def.id];
    var raw = row && row.remaining != null ? Number(row.remaining) : machinesVmSwitchDomainRemaining(v, def.id);
    var remaining = isFinite(raw) ? raw : null;
    var state = row ? machinesVmText(row.state) : '';
    if (MACHINES_VM_SWITCH_STEP_STATES.indexOf(state) < 0) {
      // With NO per-domain reading only ONE step is ever said to be moving — the one the pivot gates on.
      if (phase === 'cancelled') state = 'pending';
      else if (def.id === 'switch') state = switched ? (done ? 'done' : 'active') : 'pending';
      else if (def.id === 'history') state = switched ? 'background' : 'pending';
      else if (remaining !== null) state = remaining > 0 ? 'active' : 'done';
      else state = switched ? 'done' : (def.id === 'memory' ? 'active' : 'pending');
    }
    return { n: def.n, id: def.id, label: def.label, state: state, remaining: remaining };
  });
}
/** "1 Copy memory · 2 Copy session list · 3 Switch over · 4 History backfill (background)". */
function machinesVmSwitchStepText(view) {
  return machinesVmSwitchSteps(view).map(function (s) { return s.n + ' ' + s.label; }).join(' · ');
}
/** The step the ROLE sentence counts ("Becoming coordinator — step 1 of 3"); null when none runs. */
function machinesVmSwitchStepNumber(view) {
  if (!view || view.active !== true) return null;
  var steps = machinesVmSwitchSteps(view).slice(0, MACHINES_VM_SWITCH_GATING_STEPS);
  for (var i = 0; i < steps.length; i += 1) if (steps[i].state !== 'done') return steps[i].n;
  return MACHINES_VM_SWITCH_GATING_STEPS;
}
/** "memory 9,942 left · session list done · history 44,799 left (after the switch)"; unmeasured
 *  domains are OMITTED, never shown as zero (which would read as finished). */
function machinesVmSwitchCountsText(view) {
  var after = ['ready', 'fenced', 'done'].indexOf(machinesVmText(view && view.phase)) >= 0;
  return machinesVmSwitchSteps(view).filter(function (s) { return s.id !== 'switch'; }).map(function (s) {
    var name = s.id === 'memory' ? 'memory' : (s.id === 'sessions' ? 'session list' : 'history');
    if (s.remaining === null || s.remaining === 0) return s.state === 'done' ? name + ' done' : '';
    var count = String(s.remaining).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return name + ' ' + count + ' left' + (s.id === 'history' && after ? ' (after the switch)' : '');
  }).filter(Boolean).join(' · ');
}
/** The machine names the switch copy needs, resolved from the page's own facts. */
function machinesVmSwitchNames(facts, view) {
  var v = machinesVmIsRecord(view) ? view : {};
  var pending = Array.isArray(v.pendingMembers) ? v.pendingMembers : [];
  return {
    target: v.targetId ? machinesVmNameForId(v.targetId, facts) : '',
    old: v.oldPrimaryId ? machinesVmNameForId(v.oldPrimaryId, facts) : '',
    members: pending.map(function (id) { return machinesVmNameForId(id, facts); }).join(', '),
  };
}
/** The elapsed tail the panel shows beside the reason ("stalled since 4 min ago"); '' when unknown. */
function machinesVmSwitchSinceText(view, opts) {
  var stalled = Number(machinesVmIsRecord(view) ? view.stalledSinceMs : 0);
  var now = Number(machinesVmIsRecord(opts) ? opts.now : 0);
  if (!isFinite(stalled) || stalled <= 0 || !isFinite(now) || now <= stalled) return '';
  return 'stalled since ' + Math.floor((now - stalled) / 60000) + ' min ago';
}
/** The ONE truth model the banner, card and panel render (the presenter's words). */
function machinesSwitchTruthModel(view, opts) {
  var api = machinesVmHubPresenter();
  if (!api || typeof api.switchChip !== 'function') return null;
  var o = machinesVmIsRecord(opts) ? opts : {};
  return {
    stepNumber: machinesVmSwitchStepNumber(view),
    stepText: machinesVmSwitchStepText(view),
    steps: machinesVmSwitchSteps(view),
    counts: machinesVmSwitchCountsText(view),
    chip: api.switchChip(view, { now: o.now, names: o.names }),
    eta: api.switchEtaText(view),
    since: machinesVmSwitchSinceText(view, { now: o.now }),
    safety: api.switchSafetyText(view, o.names),
    cancellable: !!(machinesVmIsRecord(view) && view.cancellable === true),
  };
}
/** The truth model for the PAGE's facts (normalized view + resolved names), or null when none runs. */
function machinesVmSwitchTruth(facts) {
  var view = machinesSwitchView(facts);
  if (!view || !view.active) return null;
  return machinesSwitchTruthModel(view, { now: machinesVmNum(facts && facts.now), names: machinesVmSwitchNames(facts, view) });
}
/** The inline progress panel as escaped HTML — steps + counts + reason + since. */
function machinesVmSwitchPanelHtml(facts) {
  var truth = machinesVmSwitchTruth(facts);
  if (!truth) return '';
  var esc = machinesVmEscape();
  var steps = machinesVmSwitchSteps(machinesSwitchView(facts)).map(function (s) {
    var label = esc(s.n + ' ' + s.label);
    return s.state === 'active' ? '<strong>' + label + '</strong>' : label;
  }).join(' · ');
  var html = '<div class="machine-hub-switch-panel" data-machine-hub-switch-panel>'
    + '<p class="machine-hub-line">' + esc('Coordinator switch — step ' + truth.stepNumber + ' of ' + MACHINES_VM_SWITCH_GATING_STEPS) + '</p>'
    + '<p class="machine-hub-line" data-machine-hub-switch-steps>' + steps + '</p>'
    + (truth.counts ? '<p class="machine-hub-line machine-hub-switch-counts">' + esc(truth.counts) + '</p>' : '')
    + '<p class="machine-hub-line machine-hub-switch-chip" data-tone="' + esc(truth.chip.tone) + '">'
    + esc(truth.chip.text + (truth.since ? ' · ' + truth.since : '')) + '</p>';
  if (truth.eta) html += '<p class="machine-hub-line">' + esc(truth.eta) + '</p>';
  return html + '<p class="machine-hub-note">' + esc(truth.safety) + '</p></div>';
}
/** The poll plan while a switch is active — the cadence the page should be running. */
function machinesVmSwitchPoll(facts) {
  var view = machinesSwitchView(facts);
  return { active: !!(view && view.active), intervalMs: MACHINES_VM_SWITCH_POLL_MS };
}
/** The members-reach row (`_membersReachRow`), resolved from facts when they are KNOWN. */
function machinesVmSwitchReachFacts(facts, rows) {
  var list = Array.isArray(rows) ? rows : [];
  var view = machinesSwitchView(facts);
  if (!view || !Array.isArray(view.pendingMembers)) return list;
  var names = machinesVmSwitchNames(facts, view);
  return list.map(function (row) {
    if (!machinesVmIsRecord(row) || machinesVmText(row.id) !== 'members_reach') return row;
    return view.pendingMembers.length
      ? { id: 'members_reach', status: 'warn', text: 'Waiting for ' + names.members + ' to reach ' + names.target }
      : { id: 'members_reach', status: 'ok', text: 'Every machine can reach ' + names.target };
  });
}

// The coordinator id pair stays HERE (population-assignment data, not switch data): realms that load
// only this file (tests/machine-hub-ui.test.js fleetRealm) would read it as empty from the module.
function machinesVmCoordinatorIds(facts) {
  var selfHub = machinesVmSelfHub(facts);
  var population = selfHub && machinesVmIsRecord(selfHub.population) ? selfHub.population : null;
  var assignment = population && machinesVmIsRecord(population.assignment) ? population.assignment : null;
  var ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  return ids.map(machinesVmText).filter(Boolean);
}

function machinesVmMainMachineName(facts) {
  var ids = machinesVmCoordinatorIds(facts);
  return ids.length ? machinesVmNameForId(ids[0], facts) : '';
}

// ── The coordinator-sync sentences ─────────────────
// The plain sentence for a coordinator-sync code, read by the view model's own `machinesCardStatus`
// through `machinesSwitchCall` at CALL time. A fix step is kept ONLY where it names a control that
// really exists: Fleet settings' own Apply (public/js/fleet-settings-view.js:269
// `data-fleet-settings-action="apply-main"`, wired at :711, over the Main machine
// `<select data-fleet-field="main">` at :262) — the fix step this view offers. Every other code
// falls to the generic sentence ("it retries on its own"), which names no control. No sentence carries
// a raw `population_` code or an instance id — the raw code stays on the status (`code`).
var MACHINES_VM_SYNC_TEXT = Object.freeze({
  population_source_invalid: "Reachable, but this machine's name looks wrong to the other one. To fix: open Fleet settings and click Apply.",
  population_source_self: 'Reachable, but coordinator sync is pointed at this machine itself. To fix: open Fleet settings and click Apply.',
  population_source_unknown: "Reachable, but the other machine doesn't know this one. To fix: open Fleet settings and click Apply.",
  population_revision_invalid: 'Reachable, but the machine list version looks wrong. To fix: open Fleet settings and click Apply.',
  population_moved: 'Reachable, but the main machine has moved to another coordinator. To fix: open Fleet settings and click Apply.',
  population_assignment_newer: 'Reachable, but this machine holds an older machine list. To fix: open Fleet settings and click Apply.',
  population_setup_required: 'Reachable, but no main machine is chosen yet. To fix: open Fleet settings, choose a main machine, then click Apply.',
  population_role_unavailable: "Reachable, but this machine isn't set up to coordinate right now. To fix: open Fleet settings and click Apply.",
  population_target_invalid: "Reachable, but the coordinator it syncs with isn't on the machine list. To fix: open Fleet settings and click Apply.",
  population_interest_refused: 'Reachable, but the coordinator refused the sync. To fix: open Fleet settings and click Apply.',
});
var MACHINES_VM_SYNC_FALLBACK = 'Reachable, but coordinator sync keeps failing. It retries on its own.';

/** The OTHER side's name when the page's facts resolve a coordinator, else '' (never an id). */
function machinesVmSyncWithName(input) {
  var i = machinesVmIsRecord(input) ? input : {};
  var ids = machinesVmCoordinatorIds(i.facts);
  return ids.length ? machinesVmNameForId(ids[0], i.facts, '') : '';
}
/** The generic sentence: the coordinator named when facts carry one, the plain fallback otherwise. */
function machinesVmSyncGeneric(input) {
  var other = machinesVmSyncWithName(input);
  return other ? 'Reachable, but coordinator sync with ' + other + ' keeps failing. It retries on its own.' : MACHINES_VM_SYNC_FALLBACK;
}

/**
 * The one plain sentence for a coordinator-sync code. `population_assignment_mismatch` is the
 * only code that names both machines — the row's own display name and the coordinator's (`facts`) —
 * falling back to the row's name when no coordinator resolves (the row IS the coordinator in that
 * branch). An unknown code gets the generic sentence, never the raw code.
 */
function machinesVmSyncText(input) {
  var i = machinesVmIsRecord(input) ? input : {};
  var key = machinesVmText(i.code).trim().split(/[:\s]/)[0]; // same code shape machinesErrorText reads
  if (key === 'population_assignment_mismatch') {
    var name = machinesVmRowName(i.row, '') || 'That machine';
    var other = machinesVmSyncWithName(i) || name;
    return 'Reachable, but ' + name + ' and this machine have different copies of the main-machine list '
      + "(usually after a machine's id changed), so shared history can't sync. To fix: open Fleet settings "
      + 'on ' + other + ' and click Apply.';
  }
  return Object.prototype.hasOwnProperty.call(MACHINES_VM_SYNC_TEXT, key) ? MACHINES_VM_SYNC_TEXT[key] : machinesVmSyncGeneric(i);
}

// The switch half's own surface: the eight names the view model carried for it (the module's
// exports under Node, where the view model merges them back into its own surface, and this script's
// globals in a page), plus the moved names the view model's OWN remaining code still calls by hand —
// the fleet status, the highlight target, the step number, the coordinator id pair behind the role
// sentence — and `machinesVmSyncText`, which the card's status rung reads the same way.
// Nothing else in the view model reads them, so nothing else changed.
var MACHINES_SWITCH_VIEW = {
  machinesSwitchView: machinesSwitchView,
  machinesCoordinator: machinesCoordinator,
  machinesSwitchProgressText: machinesSwitchProgressText,
  machinesSwitchTruthModel: machinesSwitchTruthModel,
  machinesVmSwitchTruth: machinesVmSwitchTruth,
  machinesVmSwitchPanelHtml: machinesVmSwitchPanelHtml,
  machinesVmSwitchPoll: machinesVmSwitchPoll,
  machinesVmSwitchReachFacts: machinesVmSwitchReachFacts,
  machinesSwitchFleetStatus: machinesSwitchFleetStatus,
  machinesSwitchHighlightTarget: machinesSwitchHighlightTarget,
  machinesVmSwitchStepNumber: machinesVmSwitchStepNumber,
  machinesVmCoordinatorIds: machinesVmCoordinatorIds,
  machinesVmMainMachineName: machinesVmMainMachineName,
  machinesVmSyncText: machinesVmSyncText,
};

if (typeof module === 'object' && module.exports) {
  module.exports = MACHINES_SWITCH_VIEW;
} else if (typeof MACHINES_VIEW_MODEL === 'object' && MACHINES_VIEW_MODEL) {
  // A classic-script page (or a vm realm): the view model's own surface object takes these names,
  // exactly as the Node merge in machines-view-model.js does — one object, one set of names, both realms.
  Object.assign(MACHINES_VIEW_MODEL, MACHINES_SWITCH_VIEW);
}
