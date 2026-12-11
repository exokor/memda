// public/js/machine-hub-presenter.js
//
// ONE copy of every DOM-free Hub role / readiness / history / traffic presenter the desktop
// (public/js/app/machines-page.js) and the phone (public/m/machines.js) both need, loaded BEFORE
// both parents by public/index.html and public/m/index.html. PHONE = DESKTOP PARITY: the same bytes
// produce the same words on both surfaces; only the layout differs.
//
// WHAT THIS FILE IS NOT. No DOM, no network, no timer, no clock read on a tested path (`now` is
// always handed in), no storage. Every function is pure: canonical facts in, escaped view/HTML out.
//
// THE TWO HALVES OF A HUB ROW, KEPT APART:
//   * the DESIRED configuration the owner saved and the target published in its manifest — `enabled`,
//     `historyMode`, `revision`, `coordinatorIds`;
//   * the OBSERVED readiness the target (or this hub's own runtime) actually reported — `observed`.
// A desired `enabled: true` is NOT readiness. Missing or stale observed proof is never rendered as
// Ready, and a legacy/no-capability row says so in the ROLE sentence ("Box (older version — update to
// change its role)") — the deployment `role`/`primary` fields are never re-interpreted as hub
// authority.
//
// The card face shows the
// closed vocabulary ONLY — one ROLE sentence (`machineHubRoleSentence`) and one STATUS sentence
// (`machineHubReadiness().label`). "Unconfigured", "Degraded", "Desired: …" and a bare "rev N" never
// reach it; the revision and the raw reason code stay readable in the card's Details rows.
//
// UNKNOWN IS NOT ZERO. Absent bytes/RSS/queue/disk metrics render as "unknown"; nothing in this
// file ever substitutes 0 for a metric the payload did not carry.

// One primary + at most one standby. A fixed bound independent of the number of access hubs.
var MACHINE_HUB_MAX_COORDINATORS = 2;
var MACHINE_HUB_CAPABILITY = 'hub-role-v1';
// The closed operation lifecycle. `promoting`/`draining` are the only states a commit mints.
var MACHINE_HUB_STATES = ['unconfigured', 'promoting', 'ready', 'degraded', 'draining', 'box', 'failed', 'unknown'];
var MACHINE_HUB_OBSERVED_STATES = ['unconfigured', 'promoting', 'ready', 'degraded', 'draining', 'box', 'failed'];
// `ready`, `box` and `failed` are the only TERMINAL operation states. A `degraded` operation stays
// durable until a later background readiness read actually says otherwise.
var MACHINE_HUB_TERMINAL_OPERATION_STATES = ['ready', 'box', 'failed'];
var MACHINE_HUB_HISTORY_MODES = ['existing', 'on-demand', 'offline'];
// A freshness bound: an observed proof older than this is LABELLED, never shown as Ready.
var MACHINE_HUB_OBSERVED_FRESH_MS = 3 * 60000;
// After this long out of contact, the coordinator's peers offer "Take over as coordinator".
var MACHINE_HUB_TAKEOVER_HINT_AFTER_MS = 600000;
var MACHINE_HUB_TRAFFIC_NOTE = 'Application bytes observed (partial) — protocol/TLS wire overhead unknown';
var MACHINE_HUB_RESPONSIBILITY_NAMES = ['memory-home', 'fleet-updates'];
// A status SENTENCE never carries a raw server code. The ONE plain map normally guarantees it
// (an unknown code resolves to its own default sentence); this is the guard for a realm that loaded
// this file without public/js/machines-view-model.js.
var MACHINE_HUB_RAW_CODE_RE = /\b[a-z]+(_[a-z0-9]+)+\b/;

function machineHubEsc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

function machineHubIsRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function machineHubText(value) {
  return String(value == null ? '' : value).trim();
}

/** The ONE owner-label helper — the classic script both pages load first, else
 *  the Node require installed at the bottom of this file. */
function machineHubLabel() {
  if (MACHINE_HUB_LABEL_NODE) return MACHINE_HUB_LABEL_NODE;
  return typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
}

/** The machine's owner-facing name, in the label ladder order — never its id (and never a dial url). */
function machineHubMachineName(machine) {
  var m = machine || {};
  var lib = machineHubLabel();
  if (lib) return lib.nameOf(m, 'this machine');
  return machineHubText(m.displayName || m.hostname || m.publicOrigin) || 'this machine'; // no helper: a name, never the id
}

/** The label of the machine `id`, from the caller's own rows, else the fallback word (never the id). */
function machineHubMachineNameForId(id, opts) {
  var lib = machineHubLabel();
  var rows = (opts && (opts.machines || opts.rows)) || [];
  return lib ? lib.nameForId(id, rows, 'this machine') : 'this machine';
}

/** A finite non-negative integer read off the RAW value; anything else is `null` (never 0). */
function machineHubCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The safe id list: at most `MACHINE_HUB_MAX_COORDINATORS` distinct non-empty strings, or `null`. */
function machineHubIdList(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MACHINE_HUB_MAX_COORDINATORS) return null;
  var out = [];
  for (var i = 0; i < value.length; i += 1) {
    var id = value[i];
    if (typeof id !== 'string' || !id) return null;
    if (out.indexOf(id) !== -1) return null;
    out.push(id);
  }
  return out;
}

function machineHubCapabilities(value) {
  if (!Array.isArray(value)) return [];
  var out = [];
  for (var i = 0; i < value.length; i += 1) {
    var name = value[i];
    if (typeof name === 'string' && name && out.indexOf(name) === -1) out.push(name);
  }
  return out;
}

/** One observed/`data` proof block. A malformed one is `known: false` — never a Ready claim. */
function machineHubProof(raw, extraKeys) {
  if (!machineHubIsRecord(raw)) {
    return { known: false, ready: false, state: null, mode: null, reason: '', observedAt: 0 };
  }
  var observedAt = Number.isFinite(raw.observedAt) ? Math.max(0, Math.trunc(raw.observedAt)) : 0;
  if (typeof raw.ready !== 'boolean') {
    return { known: false, ready: false, state: null, mode: null, reason: '', observedAt: observedAt };
  }
  var state = null;
  if (MACHINE_HUB_OBSERVED_STATES.indexOf(String(raw.state)) !== -1) state = String(raw.state);
  var mode = null;
  if (extraKeys && MACHINE_HUB_HISTORY_MODES.indexOf(String(raw.mode)) !== -1) mode = String(raw.mode);
  return {
    known: true,
    ready: raw.ready === true,
    state: state,
    mode: mode,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    observedAt: observedAt,
  };
}

var MACHINE_HUB_UNKNOWN_PROOF = Object.freeze({ known: false, ready: false, state: null, mode: null, reason: '', observedAt: 0 });

/**
 * The ONE normalizer for a canonical `/api/machines` row's `hub` block (the cached verified
 * manifest facts). `null`/absent means "this row published no hub block at all" (legacy), which is a
 * different answer from "published a malformed one" — and neither is ever Ready.
 */
function machineHubNormalize(raw, opts) {
  var options = opts || {};
  var now = Number.isFinite(options.now) ? Number(options.now) : 0;
  var base = {
    present: false,
    malformed: false,
    configured: false,
    enabled: false,
    revision: 0,
    state: 'unconfigured',
    historyMode: 'existing',
    coordinatorIds: [],
    capabilities: [],
    capability: 'none',
    checkedAt: 0,
    observed: MACHINE_HUB_UNKNOWN_PROOF,
    data: MACHINE_HUB_UNKNOWN_PROOF,
    legacy: true,
  };
  if (!machineHubIsRecord(raw)) return base;

  var malformed = false;
  if (typeof raw.enabled !== 'boolean') malformed = true;
  var revision = raw.revision;
  if (raw.revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) malformed = true;
  var state = raw.state === undefined ? 'unconfigured' : String(raw.state);
  if (MACHINE_HUB_STATES.indexOf(state) === -1) {
    malformed = true;
    state = 'unknown';
  }
  var historyMode = raw.historyMode === undefined ? 'existing' : String(raw.historyMode);
  if (MACHINE_HUB_HISTORY_MODES.indexOf(historyMode) === -1) {
    malformed = true;
    historyMode = 'existing';
  }
  var coordinatorIds = machineHubIdList(raw.coordinatorIds);
  if (coordinatorIds === null) {
    malformed = true;
    coordinatorIds = [];
  }
  var capabilities = machineHubCapabilities(raw.capabilities);
  var observed = machineHubProof(raw.observed, false);
  var data = machineHubProof(raw.data, true);
  var view = {
    present: true,
    malformed: malformed,
    configured: raw.configured !== false,
    enabled: malformed ? false : raw.enabled === true,
    revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    state: state,
    historyMode: historyMode,
    coordinatorIds: coordinatorIds,
    capabilities: capabilities,
    capability: capabilities.indexOf(MACHINE_HUB_CAPABILITY) !== -1 ? MACHINE_HUB_CAPABILITY : 'older',
    checkedAt: Number.isFinite(raw.checkedAt) ? Math.max(0, Math.trunc(raw.checkedAt)) : 0,
    observed: observed,
    data: data,
    legacy: false,
  };
  view.freshness = machineHubFreshness(view, { now: now });
  return view;
}

/**
 * The freshness of the OBSERVED proof. `known: false` covers both "never reported" and "reported
 * without a usable timestamp"; `stale: true` is an OLDER-than-bound fact, which is never Ready.
 */
function machineHubFreshness(view, opts) {
  var options = opts || {};
  var now = Number.isFinite(options.now) ? Number(options.now) : 0;
  var proof = (view && view.observed) || MACHINE_HUB_UNKNOWN_PROOF;
  if (!proof.known || !proof.observedAt) {
    return { known: false, stale: true, ageMs: null, observedAt: proof.observedAt || 0, label: 'Observed: unknown' };
  }
  var ageMs = now > 0 ? Math.max(0, now - proof.observedAt) : null;
  var stale = ageMs === null ? true : ageMs > MACHINE_HUB_OBSERVED_FRESH_MS;
  return {
    known: true,
    stale: stale,
    ageMs: ageMs,
    observedAt: proof.observedAt,
    label: 'Observed: ' + (stale ? 'stale (' + machineHubAgoText(ageMs, now) + ')' : machineHubAgoText(ageMs, now)),
  };
}

/** A relative age in whole seconds/minutes (this file never calls Date.now(); `now` is injected). */
function machineHubAgoText(ms, now) {
  if (ms === null || ms === undefined) return 'unknown';
  var seconds = Math.max(0, Math.floor(Number(ms) / 1000));
  if (seconds < 60) return seconds + 's ago';
  var minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h ago';
  return Math.floor(hours / 24) + 'd ago';
}

/**
 * The ONE STATUS sentence for a machine card, from the CLOSED table. The raw
 * state and reason are never rendered — a REASON code is worded by the ONE plain map (public/js/
 * machines-view-model.js `machinesErrorText`, reached through `machineHubPlainReason`), and a state
 * with no sentence of its own (a plain `box`/`unconfigured` role, already named by the role
 * sentence) reads '' rather than an internal word.
 */
function machineHubStatusSentence(observed, freshness, now) {
  var proof = observed || MACHINE_HUB_UNKNOWN_PROOF;
  var fresh = freshness || {};
  // "we heard it was serving, but not recently" — never a bare state word, never a revision.
  if (proof.ready === true && fresh.stale === true) {
    return fresh.ageMs === null || fresh.ageMs === undefined
      ? 'Not heard from yet'
      : 'Not heard from in ' + machineHubAgoText(fresh.ageMs, now).replace(/ ago$/, '');
  }
  var s = machineHubText(proof.state);
  if (s === 'promoting') return 'Becoming an access hub…';
  if (s === 'draining') return 'Stopping being an access hub…';
  if (s === 'failed') return 'Role change failed';
  var plain = machineHubPlainReason(proof.reason);
  // The map is the ONE word for a code; a realm that did not load it says so in plain words
  // rather than painting the code itself into the pill.
  return MACHINE_HUB_RAW_CODE_RE.test(plain) ? 'Needs attention' : plain;
}

/**
 * The readiness verdict. Ready requires ALL of: a present, non-malformed `hub-role-v1` block, a
 * desired `enabled: true`, a KNOWN observed proof whose `ready` is true, and a FRESH observation.
 * `label` is the STATUS sentence ('' when the state has none); `ready`/`tone`/`state` keep
 * their meaning — other code reads them.
 */
function machineHubReadiness(view, opts) {
  var hub = view || machineHubNormalize(null, opts);
  if (!hub.present) {
    return {
      ready: false,
      tone: 'muted',
      // "Unconfigured (older version)" left the face — the ROLE sentence says what this
      // machine is and what to do about it, so this state carries no status sentence of its own.
      label: '',
      state: null,
      observed: false,
      reason: 'This machine publishes no hub-role block — it is an older or unconfigured build.',
    };
  }
  if (hub.malformed) {
    return {
      ready: false,
      tone: 'warn',
      label: "Can't read this machine's role",
      state: null,
      observed: false,
      reason: 'The hub-role block this machine published is malformed — no state is inferred from it.',
    };
  }
  if (hub.capability !== MACHINE_HUB_CAPABILITY) {
    return {
      ready: false,
      tone: 'muted',
      label: '',
      state: null,
      observed: false,
      reason: 'This machine does not publish the ' + MACHINE_HUB_CAPABILITY + ' capability; its deployment role is not hub authority.',
    };
  }
  var freshness = hub.freshness || machineHubFreshness(hub, opts);
  var observed = hub.observed;
  if (!observed.known) {
    return {
      ready: false,
      tone: 'pending',
      label: 'Not heard from yet',
      state: null,
      observed: false,
      reason: 'No observed readiness proof arrived from this machine yet.',
    };
  }
  // The collapse: "Fleet traffic setup has not named this machine" IS the setup_required
  // reason, and the shared map words it once — "No coordinator chosen yet — pick one with "Make coordinator"" —
  // whoever is asking. The dead-end instruction that pointed at the toolbar dialog stays gone (the
  // fleet bar's sentence is the ONE place the user is told what to do next).
  if (observed.ready === true && !freshness.stale) {
    return { ready: true, tone: 'ok', label: 'Ready', state: observed.state || 'ready', observed: true, reason: observed.reason };
  }
  var label = machineHubStatusSentence(observed, freshness, opts && opts.now);
  var reason = observed.reason;
  if (!reason && freshness.stale) reason = 'The observed readiness proof is stale, so nothing here is shown as Ready.';
  if (!reason && observed.ready !== true) reason = 'The target reported it is not serving yet.';
  var tone = observed.ready === true ? 'warn' : machineHubObservedTone(observed.state);
  return { ready: false, tone: tone, label: label, state: observed.state, observed: true, reason: reason };
}

// The operation lifecycle's own words (the role dialog's status line), the same plain vocabulary.
var MACHINE_HUB_OPERATION_LABELS = Object.freeze({
  promoting: 'Becoming an access hub…',
  draining: 'Stopping being an access hub…',
  ready: 'Ready',
  box: 'Box',
  degraded: 'Needs attention',
  failed: 'Role change failed',
});

function machineHubOperationLabel(state) {
  var s = String(state || '');
  return MACHINE_HUB_OPERATION_LABELS[s] || 'Unknown';
}

/**
 * The ONE ROLE sentence for a machine card. The caller resolves the population
 * assignment's coordinator and backup (`machinesVmCoordinatorIds` / `machinesVmNameForId` in
 * public/js/machines-view-model.js) and passes them as `isCoordinator` / `isBackup` /
 * `coordinatorName`; with no coordinator assigned the box reads "…reached through this hub". A machine
 * that publishes no usable role block — absent, malformed, or an older capability — is never given a
 * role it did not publish.
 *
 * `opts.probed === false` says this hub has NEVER READ the row's manifest (public/js/
 * machines-view-model.js `machinesVmRowProbed`, from the row's own `hub`/`hostname`/`build`/`stats`).
 * Such a row published nothing to be behind on, so it reads "Box — not read yet" rather than claiming
 * an older version. A caller that does not say keeps the published-role wording, which is the honest
 * reading for "a manifest WAS read and carried no usable block" — the case the older-version sentence
 * is for.
 */
function machineHubRoleSentence(hub, opts) {
  var options = opts || {};
  var view = hub || machineHubNormalize(null, options);
  // Mid-switch the TARGET is BECOMING the coordinator — ahead of every published role.
  if (options.switchStep) return 'Becoming coordinator — step ' + options.switchStep + ' of 3';
  if (!view.present || view.malformed || view.capability !== MACHINE_HUB_CAPABILITY) {
    return options.probed === false
      ? 'Box — not read yet'
      : 'Box (older version — update to change its role)';
  }
  if (options.isCoordinator === true) return 'Coordinator — phones and away machines connect here';
  if (options.isBackup === true) return 'Backup — keeps a copy, ready to take over';
  if (view.enabled) return 'Access hub — shows every machine\'s sessions';
  return 'Box — runs sessions; reached through ' + (machineHubText(options.coordinatorName) || 'this hub');
}

function machineHubObservedTone(state) {
  var s = String(state || '');
  if (s === 'degraded') return 'warn';
  if (s === 'failed') return 'bad';
  if (s === 'promoting' || s === 'draining') return 'pending';
  return 'muted';
}

function machineHubDesiredLabel(view) {
  if (!view || !view.present) return 'unconfigured';
  if (view.enabled) return 'hub';
  return view.configured ? 'box' : 'unconfigured';
}

/**
 * History mode. `existing` is EFFECTIVE ON DEMAND inside a configured population: the old
 * local copies are retained but stale, and nothing new is fetched until it is asked for. `offline`
 * is an independent opt-in that copies extra data, so it discloses the extra disk/network.
 */
function machineHubHistoryView(view, opts) {
  var options = opts || {};
  var mode = MACHINE_HUB_HISTORY_MODES.indexOf(String(view && view.historyMode)) !== -1
    ? String(view.historyMode)
    : 'existing';
  var configured = !!(view && view.configured);
  var effective = mode === 'existing' && configured ? 'on-demand' : mode;
  var label = effective === 'on-demand' ? 'On demand' : (effective === 'offline' ? 'Offline copies (opt-in)' : 'Existing');
  if (effective === 'on-demand') {
    return {
      mode: mode,
      effective: 'on-demand',
      label: label,
      extraCopies: false,
      note: mode === 'existing'
        ? 'On demand: existing local copies are kept but may be stale, and no new bodies are fetched until requested.'
        : 'On demand: no transcript or image bodies are downloaded until requested.',
    };
  }
  if (effective === 'offline') {
    return {
      mode: mode,
      effective: 'offline',
      label: label,
      extraCopies: true,
      note: 'Offline copies are an explicit opt-in: this machine keeps an extra full copy, adding extra disk use and network traffic beyond the two maintained default copies.',
      acknowledgeLabel: 'I understand this machine will hold extra offline copies (extra disk and network).',
      acknowledged: options.acknowledgeLocalOnly === true,
    };
  }
  return {
    mode: mode,
    effective: 'existing',
    label: label,
    extraCopies: false,
    note: 'Existing: this machine keeps the session copies it already has and fetches nothing new.',
  };
}

/**
 * The status pill carries the STATUS SENTENCE. A state with no sentence of its own (a
 * plain box, an older build — the role sentence already says it) renders NO pill rather than an
 * internal word such as "Unconfigured" or "Desired: …".
 */
function machineHubPillHtml(readiness) {
  var label = machineHubText(readiness && readiness.label);
  if (!label) return '';
  var tone = readiness && readiness.tone ? readiness.tone : 'muted';
  return '<span class="machine-hub-pill machine-hub-pill-' + machineHubEsc(tone) + '">' + machineHubEsc(label) + '</span>';
}

/**
 * Is this the "catching up" readiness — the two benign data-copy reasons
 * (lib/hub-role-lifecycle.js OBSERVED_REASONS) whose sentence IS the fleet banner's own
 * sentence. The banner owns that fact for THIS hub, so its own card does not repeat it as a pill; a
 * machine the banner is not about keeps its pill unchanged.
 */
var MACHINE_HUB_CATCHING_UP_REASONS = Object.freeze(['data_catching_up', 'native_catching_up']);

function machineHubCatchingUp(readiness) {
  var r = readiness || {};
  return r.ready !== true && MACHINE_HUB_CATCHING_UP_REASONS.indexOf(machineHubText(r.reason)) >= 0;
}

/**
 * The revision, the history mode, the observed proof and the raw readiness verdict are
 * readable in ONE disclosure — they left the card face but nothing was thrown away.
 * The summary says "Technical details", because these ARE the technical rows, not the card's own words.
 */
function machineHubDetailsHtml(hub, opts) {
  var rows = machineHubFactRows(hub, opts);
  return '<details class="machine-hub-details"><summary>Technical details</summary>'
    + '<dl class="machine-hub-facts">'
    + rows.map(function (row) {
      return '<dt>' + machineHubEsc(row.label) + '</dt><dd>' + machineHubEsc(row.value) + '</dd>';
    }).join('')
    + '</dl></details>';
}

function machineHubFactRows(view, opts) {
  var hub = view || machineHubNormalize(null, opts);
  var options = opts || {};
  var readiness = machineHubReadiness(hub, options);
  var history = machineHubHistoryView(hub, options);
  var freshness = hub.freshness || machineHubFreshness(hub, options);
  var revision = hub.present ? String(hub.revision) : 'unknown';
  var coordinators = hub.coordinatorIds.length
    ? hub.coordinatorIds.join(', ')
    : (hub.configured ? 'none assigned' : 'none');
  return [
    { label: 'Revision', value: revision },
    { label: 'History', value: history.label },
    { label: 'Observed', value: freshness.known ? (freshness.stale ? 'stale' : 'fresh') : 'unknown' },
    { label: 'Coordinators', value: coordinators + ' (max ' + MACHINE_HUB_MAX_COORDINATORS + ')' },
    { label: 'Readiness', value: readiness.ready ? 'ready' : 'not ready' },
  ];
}

/**
 * A hub readiness REASON is a server code. The visible sentence comes from the
 * ONE map (public/js/machines-view-model.js `machinesErrorText`); a bare presenter harness without
 * that module degrades to the code it was given rather than throwing.
 */
function machineHubPlainReason(reason) {
  var code = machineHubText(reason);
  if (!code) return '';
  if (typeof machinesErrorText === 'function') return machinesErrorText(code, code);
  return code;
}

/**
 * ONE small role section per machine card: the STATUS sentence, the Details rows
 * (revision and the raw proof), the plain reason when it adds something, and the card's actions. It
 * is appended to the EXISTING card — nothing here rebuilds the card, its sign-in draft or its
 * terminal. Every injected label/id is escaped.
 *
 * "Hub configured · rev N" / "Box · rev N" left the card face — the role sentence is the
 * card's own line (public/js/machines-card-html.js), and the revision moved into Details.
 */
function machineHubCardHtml(view, opts) {
  var hub = view || machineHubNormalize(null, opts);
  var options = opts || {};
  var id = String(options.instanceId || '');
  var readiness = machineHubReadiness(hub, options);
  var actions = machineHubActions(hub, options);
  var switchView = machineHubSwitchViewOf(options);
  var target = machineHubEsc(machineHubText(options.name) || machineHubMachineNameForId(id, options));
  // A readiness REASON is a server code (`setup_required`, `data_catching_up`, …).
  // The visible line is the plain sentence; the raw code stays in `data-hub-reason` for Details.
  var reason = readiness.ready ? '' : machineHubPlainReason(readiness.reason);
  // A `failed` operation names the outcome in the pill AND why below; a reason the pill already
  // states is never repeated.
  var reasonLine = reason && reason !== machineHubText(readiness.label) ? reason : '';
  // THE coordinator card wears its job in the pill, whatever its hub readiness happens to be.
  // On THIS hub's own card a catch-up is the fleet banner's fact, not the
  // card's, so the pill is not rendered there — every other card keeps its pill.
  var selfCard = !!id && id === machineHubText(options.selfInstanceId);
  var pill = actions.isCoordinator
    ? machineHubPillHtml({ tone: 'ok', label: 'Coordinator' })
    : (selfCard && machineHubCatchingUp(readiness) ? '' : machineHubPillHtml(readiness));
  return '<div class="machine-hub-role" data-machine-hub-role="' + machineHubEsc(id) + '" data-hub-state="' + machineHubEsc(hub.state) + '"'
    + (reason ? ' data-hub-reason="' + machineHubEsc(readiness.reason || '') + '"' : '') + '>'
    + (pill ? '<p class="machine-hub-line">' + pill + '</p>' : '')
    + machineHubDetailsHtml(hub, options)
    + (reasonLine ? '<p class="machine-hub-line machine-hub-reason">' + machineHubEsc(reasonLine) + '</p>' : '')
    + machineHubSwitchLineHtml(switchView, options)
    // The note the inert "Remove access hub" describes (aria-describedby, never `disabled`).
    + (actions.removeBlocked ? '<p class="machine-hub-line machine-hub-note" id="machine-hub-coordinator-note">Make another machine coordinator first</p>' : '')
    + '<p class="machine-hub-actions">'
    + machineHubCoordinatorButtonHtml(actions, options)
    // The switch target offers NO role button until the switch is done or cancelled.
    + (actions.roleHidden ? ''
      : '<button type="button" class="machine-hub-btn machine-hub-primary" data-machine-hub-action="role" data-machine-hub-machine="' + machineHubEsc(id) + '"'
        + (actions.removeBlocked ? ' aria-disabled="true" aria-describedby="machine-hub-coordinator-note"' : '') + '>'
        + machineHubEsc(actions.roleVerb) + ' — ' + target + '</button>')
    + '<button type="button" class="machine-hub-btn" data-machine-hub-action="history" data-machine-hub-machine="' + machineHubEsc(id) + '">'
    + machineHubEsc(actions.historyVerb) + '…</button>'
    + '</p></div>';
}

// ── the setup toolbar ───────────────────────────────────────────────────────────

function machineHubPopulationView(selfHub, opts) {
  var options = opts || {};
  var hub = machineHubIsRecord(selfHub) ? selfHub : {};
  var population = machineHubIsRecord(hub.population) ? hub.population : {};
  var assignment = machineHubIsRecord(population.assignment) ? population.assignment : null;
  var coordinatorIds = machineHubIdList(assignment && assignment.coordinatorIds);
  return {
    // The pool FILE (`/api/pool/status.poolId`, handed down by the controller) is the
    // fallback for a hub that has not been told its population yet — a minted pool with no
    // configuration is still a pool, so its Configure control is ENABLED from this id alone.
    poolId: machineHubText(population.poolId) || machineHubText(options.poolId),
    configured: population.configured === true && !!assignment,
    revision: machineHubCount(population.revision),
    authorityId: assignment ? machineHubText(assignment.authorityId) : '',
    assignmentRevision: assignment ? machineHubCount(assignment.revision) : null,
    coordinatorIds: coordinatorIds || [],
    maxCoordinators: MACHINE_HUB_MAX_COORDINATORS,
  };
}

/** The data-coordinator roots: canonical assignment first, a desired role's list as a fallback. */
function machineHubCoordinatorIds(selfHub, rows) {
  var population = machineHubPopulationView(selfHub, {});
  if (population.coordinatorIds.length) return population.coordinatorIds.slice(0, MACHINE_HUB_MAX_COORDINATORS);
  var fromRole = machineHubIdList(selfHub && selfHub.hub && selfHub.hub.coordinatorIds);
  return (fromRole || []).slice(0, MACHINE_HUB_MAX_COORDINATORS);
}

function machineHubTrafficView(selfHub, rows) {
  var hub = machineHubIsRecord(selfHub) ? selfHub : {};
  var traffic = machineHubIsRecord(hub.traffic) ? hub.traffic : null;
  var bulk = machineHubIsRecord(hub.bulk) ? hub.bulk : null;
  var bytes = traffic ? machineHubCount(traffic.applicationBytes) : null;
  var coordinators = machineHubCoordinatorIds(selfHub, rows);
  var enabledHubs = 0;
  for (var i = 0; i < (Array.isArray(rows) ? rows.length : 0); i += 1) {
    if (machineHubNormalize(rows[i] && rows[i].hub, {}).enabled) enabledHubs += 1;
  }
  if (machineHubNormalize(hub.hub, {}).enabled) enabledHubs += 1;
  return {
    applicationBytes: bytes,
    label: MACHINE_HUB_TRAFFIC_NOTE,
    partial: traffic ? traffic.partial === true : true,
    wireBytes: null,
    queueLength: bulk ? machineHubCount(bulk.queueLength) : null,
    diskBytes: bulk ? machineHubCount(bulk.diskBytes) : null,
    coordinators: coordinators,
    coordinatorCount: coordinators.length,
    maxCoordinators: MACHINE_HUB_MAX_COORDINATORS,
    enabledHubCount: enabledHubs,
  };
}

function machineHubBytesText(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return 'unknown';
  if (bytes < 1024) return bytes + ' B';
  var units = ['KB', 'MB', 'GB', 'TB'];
  var value = bytes / 1024;
  var index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return (Math.round(value * 10) / 10) + ' ' + units[index];
}

/**
 * The rows `/api/machines` sent for `selfHub.responsibilities`, in either shape, each tagged
 * with the responsibility name it answers to.
 *
 * The server (`lib/api/machines.js` `_responsibilitiesForSelf`) sends a NAME-KEYED OBJECT —
 * `{ 'memory-home': row | null, 'fleet-updates': row | null }`, or `null` when the cache is
 * unreadable — while this presenter's original contract was an ARRAY of rows. BOTH are accepted so a
 * machine running either build renders the same assignment instead of reading a real assignee as "not
 * set"; anything else (null, a string, a number) yields no rows, exactly as before. A keyed row that
 * omits its own `name` still answers to the key it was filed under.
 */
function machineHubResponsibilityRows(raw) {
  var out = [];
  var i;
  if (Array.isArray(raw)) {
    for (i = 0; i < raw.length; i += 1) {
      if (machineHubIsRecord(raw[i])) out.push({ name: machineHubText(raw[i].name), row: raw[i] });
    }
    return out;
  }
  if (!machineHubIsRecord(raw)) return out;
  for (i = 0; i < MACHINE_HUB_RESPONSIBILITY_NAMES.length; i += 1) {
    var name = MACHINE_HUB_RESPONSIBILITY_NAMES[i];
    var row = raw[name];
    // A `null` value or a missing key means not assigned — never a row.
    if (machineHubIsRecord(row)) out.push({ name: machineHubText(row.name) || name, row: row });
  }
  return out;
}

function machineHubResponsibilityView(selfHub, opts) {
  var hub = machineHubIsRecord(selfHub) ? selfHub : {};
  var rows = machineHubResponsibilityRows(hub.responsibilities);
  var out = [];
  for (var i = 0; i < MACHINE_HUB_RESPONSIBILITY_NAMES.length; i += 1) {
    var name = MACHINE_HUB_RESPONSIBILITY_NAMES[i];
    var row = null;
    for (var j = 0; j < rows.length; j += 1) {
      if (rows[j].name === name) row = rows[j].row;
    }
    out.push({
      name: name,
      label: name === 'memory-home' ? 'Shared memory home' : 'Update coordinator',
      assigneeInstanceId: row ? machineHubText(row.assigneeInstanceId) : '',
      revision: row ? machineHubCount(row.revision) : null,
      assigned: !!row,
      // A DIFFERENT home is a migration, never an implicit overwrite.
      migrationRequired: name === 'memory-home' && !!row && machineHubText(row.assigneeInstanceId) !== machineHubText((opts || {}).selfInstanceId),
    });
  }
  return out;
}

/**
 * The bottom "Fleet traffic setup" toolbar is GONE. Its whole form now lives in the
 * collapsed Fleet settings section (public/js/fleet-settings-view.js), and the pool coordinates, the
 * data coordinators and the traffic/queue sentences moved there with it. Nothing on the page mounts
 * a toolbar host any more.
 */

// ── dialogs: fragments the controller assembles (pure strings, escaped) ──────────────────────────

function machineHubEffectsView(effects, opts) {
  var options = opts || {};
  var source = machineHubIsRecord(effects) ? effects : {};
  var unknown = source.effectsUnknown !== false;
  var rows = [];
  var viewers = machineHubCount(source.activeViewers);
  var pending = machineHubCount(source.pendingRequests);
  // This file's own rule — an UNKNOWN sample is NEVER rendered as a hard zero. When the
  // provider says the sample is unknown, both counts read "unknown" even if the count is a real 0.
  rows.push({ label: 'People viewing this machine now', value: (unknown || viewers === null) ? 'unknown' : String(viewers) });
  rows.push({ label: 'Requests in flight', value: (unknown || pending === null) ? 'unknown' : String(pending) });
  // For a PROMOTION the other-hub and coordinator-blocker rows can never change the outcome
  // (blockers gate demotion only, and `alternateHubs` excludes self by construction), so they are
  // omitted rather than shown as unreadable noise. A demotion keeps all four rows.
  if (options.promotion !== true) {
    var alternates = Array.isArray(source.alternateHubs) ? source.alternateHubs : [];
    rows.push({
      label: 'Other hubs',
      value: alternates.length
        ? alternates.map(function (hub) { return machineHubText((hub && hub.label) || (hub && hub.instanceId)); }).filter(Boolean).join(', ')
        : (unknown ? 'unknown' : 'none'),
    });
    var blockers = Array.isArray(source.coordinatorBlockers) ? source.coordinatorBlockers : [];
    rows.push({
      label: 'Coordinator blockers',
      value: blockers.length
        ? blockers.map(function (row) { return machineHubText(row && row.name) + ' (' + machineHubText(row && row.assigneeInstanceId) + ')'; }).join(', ')
        : (unknown ? 'unknown' : 'none'),
    });
  }
  var alternatesAll = Array.isArray(source.alternateHubs) ? source.alternateHubs : [];
  var blockersAll = Array.isArray(source.coordinatorBlockers) ? source.coordinatorBlockers : [];
  return {
    rows: rows,
    unknown: unknown,
    viewers: viewers,
    pending: pending,
    blockers: blockersAll,
    alternates: alternatesAll,
    note: unknown
      ? 'These effects are partially unknown — an incomplete sample is never proof that nothing is affected.'
      : '',
  };
}

function machineHubEffectsHtml(effects, opts) {
  var view = machineHubEffectsView(effects, opts);
  var html = '<ul class="machine-hub-effect-list">' + view.rows.map(function (row) {
    return '<li><span class="machine-hub-effect-label">' + machineHubEsc(row.label) + '</span> '
      + '<span class="machine-hub-effect-value">' + machineHubEsc(row.value) + '</span></li>';
  }).join('') + '</ul>';
  if (view.note) html += '<p class="machine-hub-note">' + machineHubEsc(view.note) + '</p>';
  return html;
}

/**
 * The demotion coordinator blocker text: the responsibility NAMES plus the next setup
 * action. It never closes viewers and never rewrites a creator/session owner.
 */
function machineHubBlockerHtml(blockers, opts) {
  var rows = Array.isArray(blockers) ? blockers : [];
  if (!rows.length) return '';
  var names = rows.map(function (row) {
    var name = machineHubText(row && row.name);
    return name ? name + (row.assigneeInstanceId ? ' (' + machineHubText(row.assigneeInstanceId) + ')' : '') : '';
  }).filter(Boolean);
  return '<p class="machine-hub-blocker" role="status">This machine still holds ' + machineHubEsc(names.join(', '))
    + '. Reassign that responsibility in Fleet traffic setup first — this action does not close viewers or change who owns a session.</p>';
}

/** The owner-channel failure: a concrete explanation plus a SAFE settings link, never a token. */
function machineHubChannelFailure(code, payload) {
  var status = String(code || '');
  if (status === 'owner_channel_required' || status === 'loopback_only' || status === 'not_owner') {
    return {
      code: status,
      title: 'Owner channel unavailable',
      detail: 'A hub role can only be changed from this machine\'s own owner session on loopback. A paired-machine, pool or reach credential is never the owner.',
      action: 'Open this machine\'s settings on the target and sign in there, then retry.',
      retryable: false,
    };
  }
  if (status === 'machine_unreachable' || status === 'owner_channel_bad_response') {
    return {
      code: status,
      title: 'Owner channel could not be reached',
      detail: 'This hub could not prove it was talking to the pinned target machine, so nothing was changed.',
      action: 'Check that the target is running and reachable from this hub, then retry.',
      retryable: true,
    };
  }
  if (status === 'role_revision_conflict' || status === 'preflight_stale' || status === 'population_revision_conflict') {
    return {
      code: status,
      title: 'The saved configuration changed',
      // The refusal stays in the map's own words — the code rides the `data-code` attribute.
      detail: machineHubPlainReason(status) + ' The facts were re-read, so nothing was committed automatically.',
      action: 'Review the refreshed facts and confirm again.',
      retryable: true,
    };
  }
  return {
    code: status || 'unknown',
    title: 'The request was refused',
    detail: 'The target refused this change; nothing was changed here.',
    action: 'Fix the reported problem, then retry.',
    retryable: true,
  };
}

/**
 * A SAFE link to the target's own Machines settings. Rejects a javascript:/data: URL, any
 * embedded credentials, a non-http(s) scheme and an untrusted origin. It NEVER carries a token: the
 * caller is expected to have the user sign in ON the target.
 */
function machineHubSafeSettingsUrl(machine, opts) {
  var options = opts || {};
  var trusted = Array.isArray(options.trustedOrigins) ? options.trustedOrigins : [];
  var raw = machineHubText(options.settingsUrl)
    || machineHubText(machine && (machine.url || machine.publicOrigin || machine.publicUrl));
  if (!raw) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^https?:/i.test(raw)) return '';
  var parsed;
  try {
    parsed = new URL(raw, machineHubText(options.baseOrigin) || undefined);
  } catch (error) {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (trusted.length && trusted.indexOf(parsed.origin) === -1) return '';
  // The query string is DROPPED on purpose: a settings link never carries a hub's own token or any
  // other credential across origins, so the only thing that survives is the target's origin + path.
  var path = parsed.pathname === '/' ? '/' : parsed.pathname;
  return parsed.origin + path + '#machines';
}

function machineHubChannelHtml(failure, settingsUrl) {
  var view = failure || machineHubChannelFailure('', {});
  var link = settingsUrl
    ? '<p class="machine-hub-actions"><a class="machine-hub-btn" href="' + machineHubEsc(settingsUrl) + '" data-machine-hub-settings>Open this machine\'s settings</a></p>'
    : '';
  return '<div class="machine-hub-channel" role="status" data-code="' + machineHubEsc(view.code || '') + '">'
    + '<p class="machine-hub-line"><strong>' + machineHubEsc(view.title) + '</strong></p>'
    + '<p class="machine-hub-line">' + machineHubEsc(view.detail) + '</p>'
    + (view.action ? '<p class="machine-hub-line">' + machineHubEsc(view.action) + '</p>' : '')
    + link + '</div>';
}

/** The exact preflight/PUT body for one intent. Only the fields the contract names are sent. */
function machineHubRoleRequest(view, opts) {
  var options = opts || {};
  var hub = view || machineHubNormalize(null, options);
  var enabled = options.enabled === undefined ? !hub.enabled : options.enabled === true;
  var body = {
    enabled: enabled === true,
    historyMode: options.historyMode || machineHubHistoryView(hub, options).effective,
    expectedRevision: machineHubCount(options.expectedRevision) === null ? hub.revision : options.expectedRevision,
  };
  var coordinatorIds = machineHubIdList(options.coordinatorIds);
  if (coordinatorIds && coordinatorIds.length) body.coordinatorIds = coordinatorIds;
  if (options.acknowledgeLocalOnly === true) body.acknowledgeLocalOnly = true;
  return body;
}

function machineHubOperationView(operation, opts) {
  if (!machineHubIsRecord(operation)) {
    return { known: false, state: 'unknown', label: 'Unknown', terminal: false, reason: '', requestId: '' };
  }
  var state = String(operation.state || 'unknown');
  var terminal = MACHINE_HUB_TERMINAL_OPERATION_STATES.indexOf(state) !== -1;
  var details = machineHubIsRecord(operation.details) ? operation.details : {};
  return {
    known: true,
    requestId: machineHubText(operation.requestId),
    state: state,
    label: machineHubOperationLabel(state),
    terminal: terminal,
    // A durable `degraded` is NOT terminal: only a later readiness read may say otherwise.
    durableDegraded: state === 'degraded',
    reason: machineHubText(operation.reason || details.reason),
    error: machineHubText(operation.lastError || details.error),
  };
}

/** The canonical assignment copy: constant config + a NON-cryptographic configuration fingerprint. */
function machineHubCanonicalAssignmentJson(assignment) {
  var source = machineHubIsRecord(assignment) ? assignment : {};
  var ids = machineHubIdList(source.coordinatorIds) || [];
  return JSON.stringify({
    poolId: machineHubText(source.poolId),
    authorityId: machineHubText(source.authorityId),
    revision: machineHubCount(source.revision) || 0,
    coordinatorIds: ids,
  });
}

function machineHubConfigFingerprint(assignment) {
  var text = machineHubCanonicalAssignmentJson(assignment);
  var hash = 0x811c9dc5;
  for (var i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return 'cfg-' + hash.toString(16).padStart(8, '0');
}

function machineHubConfigCopyText(assignment) {
  var source = machineHubIsRecord(assignment) ? assignment : {};
  return 'CTM population configuration — no secrets (the shared pool credential is never included)\n'
    + 'fingerprint: ' + machineHubConfigFingerprint(source) + '\n'
    + 'assignment: ' + machineHubCanonicalAssignmentJson(source);
}

/**
 * The coordinator choices offered in the setup form: THIS machine first, then every known row, each
 * at most once, never more than the two the contract admits.
 */
function machineHubCoordinatorChoices(selfHub, rows, opts) {
  var options = opts || {};
  var choices = [];
  var seen = {};
  function push(id, name, isSelf, enabled) {
    var value = machineHubText(id);
    if (!value || seen[value]) return;
    seen[value] = true;
    choices.push({ instanceId: value, name: machineHubText(name) || value, self: isSelf === true, enabled: enabled !== false });
  }
  push(options.selfInstanceId, options.selfName || (options.selfInstanceId ? options.selfInstanceId : ''), true, true);
  for (var i = 0; i < (Array.isArray(rows) ? rows.length : 0); i += 1) {
    var row = rows[i] || {};
    var hub = machineHubNormalize(row.hub, {});
    push(row.instanceId, machineHubMachineName(row), false, hub.present ? !hub.malformed : true);
  }
  return choices.slice(0, 64);
}

function machineHubCoordinatorPlan(selectedIds) {
  var ids = machineHubIdList(selectedIds);
  if (ids === null) {
    return { ok: false, reason: 'at most ' + MACHINE_HUB_MAX_COORDINATORS + ' distinct coordinator ids are allowed', coordinatorIds: [] };
  }
  if (!ids.length) return { ok: false, reason: 'choose at least one data coordinator', coordinatorIds: [] };
  return { ok: true, reason: '', coordinatorIds: ids };
}

// ── The role dialog's own WORDS, as pure builders ────────────────────────────
// The controller owns the DOM, the focus trap and the request lifecycle; every sentence the dialog
// shows is built HERE, from already-resolved facts, so desktop, phone and the unit spec read the same
// string. No DOM, no state, no clock: canonical facts in, escaped view/HTML out.

// A stale preview is REFUSED VISIBLY. Each code names WHY the saved plan no longer
// matches and what the user must do — a fresh Preview click, never an automatic re-preview (an
// auto re-preview produces the identical "Previewed" line, which is the dead-button bug).
var MACHINE_HUB_STALE_TEXT = Object.freeze({
  preflight_stale: 'This preview expired or the facts changed. Click Preview again — nothing was changed.',
  role_revision_conflict: 'The hub setting was changed elsewhere. Click Preview again — nothing was changed.',
  population_revision_conflict: 'Fleet traffic setup changed. Click Preview again — nothing was changed.',
});

/** The one list of ids the dialog aims at, in DOM order — the focus trap walks exactly this. */
function machineHubDialogFocusIds(model) {
  var ids = [];
  var fields = (model && model.fields) || [];
  for (var i = 0; i < fields.length; i += 1) ids.push('machine-hub-field-' + fields[i]);
  var actions = (model && model.actions) || [];
  for (var j = 0; j < actions.length; j += 1) ids.push('machine-hub-action-' + actions[j].id);
  return ids;
}

/**
 * The change line states the user's own act and its destination — no CAS revision (an internal
 * counter whose number the user cannot act on), no "owner session"/"channel" jargon. The identity line
 * already names the target, and a REMOTE target's line says where the request goes.
 */
function machineHubChangeLine(facts) {
  var f = facts || {};
  var line = 'Change: ' + (f.enabled === true ? 'make this machine a hub' : 'make this machine a box');
  if (f.isSelf !== true) line += ' · sent to ' + machineHubText(f.name) + ' over its owner connection';
  return line;
}

/**
 * The setup note states nothing. Its two sentences were dead ends — a pointer at the
 * toolbar dialog to name this machine as primary, and one to choose it there — and the
 * fleet bar's sentence plus the toolbar's own line now carry that fact once. The seam stays (an
 * empty note renders nothing) so a later change can put ONE true sentence back without re-plumbing the
 * dialog.
 */
function machineHubSetupNote(facts) {
  void facts;
  return '';
}

/**
 * "this machine's population is not configured" is ONE fact, decided from the caller's own
 * resolved population record — the setup note and the self card's label share it, so a node can never
 * be told two different things about the same population.
 */
function machineHubPopulationNotConfigured(population) {
  return !!(population && population.configured === false);
}

/** The outcome sentence, in the user's own terms. */
function machineHubSavedLine(facts) {
  var f = facts || {};
  return 'Saved — ' + machineHubText(f.name) + ' is now a ' + (f.enabled === true ? 'hub' : 'box') + '.';
}

/** The saved sentence leads; a status the operation read wrote rides after it, never instead. */
function machineHubSavedStatus(savedLine, current) {
  var line = machineHubText(current);
  return line.indexOf('Operation ') === 0
    ? savedLine + ' ' + line
    : (line.indexOf(savedLine) === 0 ? line : savedLine);
}

/** The history radio group, one option per mode, with the SELECTED policy ticked. */
function machineHubHistoryOptionsHtml(hub, selected) {
  var html = '';
  for (var i = 0; i < MACHINE_HUB_HISTORY_MODES.length; i += 1) {
    var mode = MACHINE_HUB_HISTORY_MODES[i];
    var label = mode === 'on-demand' ? 'On demand (recommended)' : (mode === 'offline' ? 'Offline copies (extra disk/network)' : 'Existing copies');
    html += '<label class="machine-hub-choice"><input type="radio" id="machine-hub-field-history-' + machineHubEsc(mode) + '"'
      + ' data-machine-hub-focus="machine-hub-field-history-' + machineHubEsc(mode) + '"'
      + ' name="machine-hub-history" value="' + machineHubEsc(mode) + '"' + (mode === selected ? ' checked' : '') + '> '
      + machineHubEsc(label) + '</label>';
  }
  return html;
}

/**
 * The ONE history fieldset — the three radios and the acknowledgements that apply —
 * is shared by the role dialog and the history-only dialog, so the two surfaces cannot drift and
 * every control in it carries the focus id the trap walks. `enabled` is the role the dialog would
 * SEND (unchanged, for the history dialog); the local-only acknowledgement only means something for a
 * demotion of a machine that is currently a hub, so it is rendered (and so focusable) only there.
 */
function machineHubHistoryFieldsetHtml(hub, selected, enabled) {
  return '<div class="machine-hub-fieldset"><p class="machine-hub-line"><strong>History policy</strong></p>'
    + machineHubHistoryOptionsHtml(hub, selected)
    // The extra-copy acknowledgement only means something for the Offline mode, so its row
    // is hidden (and therefore not focusable) until Offline is the SELECTED policy. The inline
    // `display` rides WITH the attribute: `.machine-hub-choice` declares `display: block`, which
    // outranks the UA `[hidden] { display: none }` rule, so the attribute alone leaves the row
    // PAINTED in a real browser (the render pass caught exactly that).
    + '<label class="machine-hub-choice" id="machine-hub-field-offline-ack-row"' + (selected === 'offline' ? '' : ' hidden style="display:none"')
    + '><input type="checkbox" id="machine-hub-field-offline-ack"'
    + ' data-machine-hub-focus="machine-hub-field-offline-ack" data-machine-hub-ack="offline"> '
    + machineHubEsc('I understand this machine will hold extra offline copies (extra disk and network).') + '</label>'
    + (!enabled && hub.enabled ? '<label class="machine-hub-choice"><input type="checkbox" id="machine-hub-field-local-ack"'
      + ' data-machine-hub-focus="machine-hub-field-local-ack" data-machine-hub-ack="local"> '
      + machineHubEsc('This is my last known hub — continue with a local-only configuration.') + '</label>' : '')
    + '</div>';
}

/**
 * The focus ids of ONE dialog's own controls, in visual order. EVERY radio of the
 * history group is a tab stop (not only the selected one), the offline acknowledgement is in the
 * order (the trap's own `isTabbable` drops it again while it is hidden), and the local-only
 * acknowledgement joins only when the fieldset rendered it at all. The `machine-hub-field-` ids are
 * the very ids the markup declares, so the list can never name a control that does not exist.
 */
function machineHubDialogFieldIds(enabled, historyHub) {
  var ids = [];
  for (var i = 0; i < MACHINE_HUB_HISTORY_MODES.length; i += 1) ids.push('history-' + MACHINE_HUB_HISTORY_MODES[i]);
  ids.push('offline-ack');
  if (!enabled && historyHub && historyHub.enabled) ids.push('local-ack');
  return ids;
}

/**
 * The modal SHELL around a model's own body/footer — ONE copy of this markup for every dialog surface
 * (role, config, responsibilities), escaped, so the chrome can never drift between them.
 */
function machineHubModalHtml(model) {
  var m = model || {};
  return '<div class="machine-hub-modal-card" role="dialog" aria-modal="true" aria-labelledby="machine-hub-dialog-title"'
    + ' data-machine-hub-dialog="' + machineHubEsc(m.id || '') + '">'
    + '<h3 id="machine-hub-dialog-title" class="machine-hub-modal-title">' + machineHubEsc(m.title) + '</h3>'
    + '<p class="machine-hub-modal-status" id="machine-hub-dialog-status" role="status" aria-live="polite">' + machineHubEsc(m.status || '') + '</p>'
    + m.body + '<p class="machine-hub-actions">' + m.footer + '</p></div>';
}

/**
 * The dialog's effects box: the heading, the rows, the setup note when the target says
 * setup is required, the demotion blocker sentence, and the History line read from the SAME
 * `historyView` the note above the radios came from. Pure: the caller hands in the resolved strings.
 */
function machineHubEffectsPanel(effects, opts) {
  var options = opts || {};
  return '<p class="machine-hub-line"><strong>What changes</strong></p>'
    + machineHubEffectsHtml(effects, { promotion: options.promotion === true })
    + (options.setupRequired === true && machineHubText(options.setupNote)
      ? '<p class="machine-hub-note">' + machineHubEsc(options.setupNote) + '</p>'
      : '')
    + machineHubBlockerHtml(options.blockers, {})
    + '<p class="machine-hub-line">' + machineHubEsc('History: ' + machineHubText(options.historyLabel)) + '</p>';
}

/**
 * The whole role dialog, built from RESOLVED facts (`machineId`, `name`, `hub`,
 * `enabled`, `selected`, `isSelf`) — the caller owns how those facts were read. The identity line
 * names the target; the change line says what the user is doing; the note follows the SELECTION; the
 * acknowledgement row is hidden (and so not focusable) unless Offline is the selection; and no
 * internal channel kind or CAS counter is ever rendered.
 */
function machineHubRoleDialogModel(facts) {
  var f = facts || {};
  var machineId = String(f.machineId || '');
  var name = machineHubText(f.name);
  var hub = f.hub || {};
  var enabled = f.enabled === true;
  var selected = f.selected;
  var historyNote = machineHubHistoryView({ historyMode: selected, configured: hub.configured }, {});
  var body = '<p class="machine-hub-line">Target: <strong>' + machineHubEsc(name) + '</strong> · '
    + machineHubEsc(machineId) + '</p>'
    + '<p class="machine-hub-line">' + machineHubEsc(machineHubChangeLine({ enabled: enabled, isSelf: f.isSelf, name: name })) + '</p>'
    + '<p class="machine-hub-line" id="machine-hub-dialog-history-note">' + machineHubEsc(historyNote.note) + '</p>'
    + machineHubHistoryFieldsetHtml(hub, selected, enabled)
    // The SAME exact id `effectsHost()` looks up (`machine-hub-dialog-effects`), so preview,
    // refusal and settings-link HTML actually render into THIS modal. Only one dialog is open at
    // a time (closeDialog on open), so the document keeps exactly one such node — no second modal.
    + '<div class="machine-hub-effects" id="machine-hub-dialog-effects" data-machine-hub-effects'
    + ' role="status" aria-live="polite">' + machineHubEsc('Run Preview to see what this change does.') + '</div>';
  return {
    id: 'role-' + machineId, /* machine-id-ok: the dialog's own DOM/element key, never owner-facing text */
    machineId: machineId,
    title: (enabled ? 'Promote ' : 'Demote ') + name + (enabled ? ' to hub' : ' to box'),
    status: 'Nothing has been sent yet — preview first.',
    enabled: enabled,
    historyMode: selected,
    step: 'idle',
    // ALL THREE radios and every rendered acknowledgement are tab stops, in
    // visual order — the trap already drops the ones that are hidden or cannot take focus.
    fields: machineHubDialogFieldIds(enabled, hub),
    actions: [
      // The id is the STABLE literal the footer's Confirm button carries (`machine-hub-action-confirm`);
      // the focus trap walks these ids, so it can never be a value that does not exist.
      { id: 'confirm', label: 'Confirm ' + (enabled ? 'promotion' : 'demotion'), action: 'confirm' },
      { id: 'preflight', label: 'Preview effects', action: 'preflight' },
      { id: 'reload', label: 'Reload facts', action: 'reload' },
      { id: 'cancel', label: 'Cancel', action: 'cancel' },
    ],
    body: body,
    footer: '<button type="button" class="machine-hub-btn machine-hub-primary" data-machine-hub-action="preflight"'
      + ' id="machine-hub-action-preflight" data-machine-hub-focus="machine-hub-action-preflight">Preview effects</button> '
      + '<button type="button" class="machine-hub-btn" data-machine-hub-action="confirm" id="machine-hub-action-confirm"'
      + ' data-machine-hub-focus="machine-hub-action-confirm" aria-disabled="true" aria-describedby="machine-hub-dialog-status">Confirm ' + machineHubEsc(enabled ? 'promotion' : 'demotion') + '</button> '
      + '<button type="button" class="machine-hub-btn" data-machine-hub-action="reload" id="machine-hub-action-reload"'
      + ' data-machine-hub-focus="machine-hub-action-reload">Reload facts</button> '
      + '<button type="button" class="machine-hub-btn" data-machine-hub-action="cancel" id="machine-hub-action-cancel"'
      + ' data-machine-hub-focus="machine-hub-action-cancel">Cancel</button>',
  };
}

/**
 * The HISTORY-ONLY dialog. "History settings…" must never open a relabelled
 * promote/demote dialog, so this model is its own: it shows the three history radios (plus the
 * acknowledgements that apply) and ONE action, "Save history setting". It commits through the SAME
 * role contract the role dialog uses, with `enabled` UNCHANGED — the current value read off the
 * target's own role block is sent straight back, so this dialog can only ever change the history
 * policy. The words "Promote", "Demote" and "Confirm promotion" appear nowhere in it.
 */
function machineHubHistoryDialogModel(facts) {
  var f = facts || {};
  var machineId = String(f.machineId || '');
  var name = machineHubText(f.name);
  var hub = f.hub || {};
  // `hub.enabled` is the CURRENT role — never a target role. This dialog changes the history policy.
  var enabled = hub.enabled === true;
  var selected = MACHINE_HUB_HISTORY_MODES.indexOf(String(f.selected)) !== -1 ? String(f.selected) : 'existing';
  var historyNote = machineHubHistoryView({ historyMode: selected, configured: hub.configured }, {});
  var body = '<p class="machine-hub-line">Target: <strong>' + machineHubEsc(name) + '</strong> · '
    + machineHubEsc(machineId) + '</p>'
    + '<p class="machine-hub-line" id="machine-hub-dialog-history-note">' + machineHubEsc(historyNote.note) + '</p>'
    + machineHubHistoryFieldsetHtml(hub, selected, enabled)
    + '<div class="machine-hub-effects" id="machine-hub-dialog-effects" data-machine-hub-effects'
    + ' role="status" aria-live="polite"></div>';
  return {
    id: 'history-' + machineId, /* machine-id-ok: the dialog's own DOM/element key, never owner-facing text */
    machineId: machineId,
    title: 'History settings — ' + name,
    status: 'Nothing has been saved yet.',
    historyOnly: true,
    // The value this dialog sends back unchanged. It is only ever read (never changed) here.
    enabled: enabled,
    historyMode: selected,
    step: 'idle',
    fields: machineHubDialogFieldIds(enabled, hub),
    actions: [
      { id: 'history-save', label: 'Save history setting', action: 'history-save' },
      { id: 'cancel', label: 'Cancel', action: 'cancel' },
    ],
    body: body,
    footer: '<button type="button" class="machine-hub-btn machine-hub-primary" data-machine-hub-action="history-save"'
      + ' id="machine-hub-action-history-save" data-machine-hub-focus="machine-hub-action-history-save">Save history setting</button> '
      + '<button type="button" class="machine-hub-btn" data-machine-hub-action="cancel" id="machine-hub-action-cancel"'
      + ' data-machine-hub-focus="machine-hub-action-cancel">Cancel</button>',
  };
}

/** For the history dialog: the outcome sentence names the policy, never a role it did not change. */
function machineHubHistorySavedLine(facts) {
  var f = facts || {};
  var label = machineHubHistoryView({ historyMode: f.historyMode, configured: true }, {}).label;
  return 'Saved — ' + machineHubText(f.name) + ' now keeps history: ' + label + '.';
}

/** The UI's own summary of what a saved configuration means, kept apart from runtime observations. */
function machineHubConfigSummary(selfHub, opts) {
  var population = machineHubPopulationView(selfHub, opts);
  var responsibilities = machineHubResponsibilityView(selfHub, opts);
  var memoryHome = null;
  for (var i = 0; i < responsibilities.length; i += 1) {
    if (responsibilities[i].name === 'memory-home') memoryHome = responsibilities[i];
  }
  return {
    population: population,
    responsibilities: responsibilities,
    memoryHomeMissing: !!(memoryHome && !memoryHome.assigned),
    // A missing home explains a pending/degraded hub without pretending the setup is complete.
    setupWarning: memoryHome && !memoryHome.assigned
      ? 'No shared memory home is assigned, so a hub stays pending/degraded until one is chosen here.'
      : '',
    migrationRequired: !!(memoryHome && memoryHome.assigned && memoryHome.migrationRequired),
  };
}

var MACHINE_HUB_PRESENTER = {
  MAX_COORDINATORS: MACHINE_HUB_MAX_COORDINATORS,
  CAPABILITY: MACHINE_HUB_CAPABILITY,
  STATES: MACHINE_HUB_STATES,
  HISTORY_MODES: MACHINE_HUB_HISTORY_MODES,
  OBSERVED_FRESH_MS: MACHINE_HUB_OBSERVED_FRESH_MS,
  TRAFFIC_NOTE: MACHINE_HUB_TRAFFIC_NOTE,
  escape: machineHubEsc,
  isRecord: machineHubIsRecord,
  text: machineHubText,
  machineName: machineHubMachineName,
  normalize: machineHubNormalize,
  readiness: machineHubReadiness,
  freshness: machineHubFreshness,
  desiredLabel: machineHubDesiredLabel,
  historyView: machineHubHistoryView,
  // The coordinator switch's own words (actions, the coordinator button, the
  // progress line, the chip/ETA/safety sentences) are merged in at the bottom of this file, from
  // public/js/machine-hub-switch-words.js — the same eight keys this object carried before the split.
  facts: machineHubFactRows,
  // The ONE role sentence, and the Card's Details rows (revision + raw proof).
  roleSentence: machineHubRoleSentence,
  detailsHtml: machineHubDetailsHtml,
  operationLabel: machineHubOperationLabel,
  cardHtml: machineHubCardHtml,
  populationView: machineHubPopulationView,
  trafficView: machineHubTrafficView,
  bytesText: machineHubBytesText,
  responsibilities: machineHubResponsibilityView,
  // setupToolbarHtml is gone — the Fleet settings section
  // (public/js/fleet-settings-view.js) owns that form now.
  effects: machineHubEffectsView,
  effectsHtml: machineHubEffectsHtml,
  blockerHtml: machineHubBlockerHtml,
  // The role dialog's own words and the saved line.
  STALE_TEXT: MACHINE_HUB_STALE_TEXT,
  // The ONE plain sentence for a server code (a hub readiness reason, a refusal) — the
  // view model's map, reached through the presenter so both surfaces word a code the same way.
  plainReason: machineHubPlainReason,
  dialogFocusIds: machineHubDialogFocusIds,
  changeLine: machineHubChangeLine,
  setupNote: machineHubSetupNote,
  populationNotConfigured: machineHubPopulationNotConfigured,
  savedLine: machineHubSavedLine,
  savedStatus: machineHubSavedStatus,
  historyOptionsHtml: machineHubHistoryOptionsHtml,
  historyFieldsetHtml: machineHubHistoryFieldsetHtml,
  dialogFieldIds: machineHubDialogFieldIds,
  effectsPanel: machineHubEffectsPanel,
  roleDialogModel: machineHubRoleDialogModel,
  // The history-only dialog and its own saved sentence.
  historyDialogModel: machineHubHistoryDialogModel,
  historySavedLine: machineHubHistorySavedLine,
  modalHtml: machineHubModalHtml,
  channelFailure: machineHubChannelFailure,
  safeSettingsUrl: machineHubSafeSettingsUrl,
  channelHtml: machineHubChannelHtml,
  roleRequest: machineHubRoleRequest,
  operationView: machineHubOperationView,
  canonicalAssignmentJson: machineHubCanonicalAssignmentJson,
  configFingerprint: machineHubConfigFingerprint,
  configCopyText: machineHubConfigCopyText,
  coordinatorChoices: machineHubCoordinatorChoices,
  coordinatorPlan: machineHubCoordinatorPlan,
  configSummary: machineHubConfigSummary,
};

if (typeof module === 'object' && module.exports) module.exports = MACHINE_HUB_PRESENTER;
// The coordinator-switch half moved VERBATIM to public/js/machine-hub-switch-words.js,
// which both pages load IMMEDIATELY after this one: its surface is merged back here (every key this
// object carried before the split is still carried), and the moved names this file's own code still
// calls — the card's actions, the coordinator button and the progress line — are bound from its
// module. In a browser those calls are already that script's globals, so nothing below runs there.
var MACHINE_HUB_SWITCH_WORDS_NODE = null;
// The ONE owner-label helper under Node (a classic-script page reads the global instead).
var MACHINE_HUB_LABEL_NODE = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { MACHINE_HUB_LABEL_NODE = require('./core/machine-owner-label.js'); } catch (e) { MACHINE_HUB_LABEL_NODE = null; /* expected: a bare harness without the label helper — names degrade to displayName/hostname, never an id */ }
  try { MACHINE_HUB_SWITCH_WORDS_NODE = require('./machine-hub-switch-words.js'); } catch (e) { MACHINE_HUB_SWITCH_WORDS_NODE = null; /* expected: a bare harness without the switch words — its names degrade away */ }
  if (MACHINE_HUB_SWITCH_WORDS_NODE) Object.assign(module.exports, MACHINE_HUB_SWITCH_WORDS_NODE);
  var machineHubActions = MACHINE_HUB_SWITCH_WORDS_NODE && MACHINE_HUB_SWITCH_WORDS_NODE.actions, machineHubSwitchViewOf = MACHINE_HUB_SWITCH_WORDS_NODE && MACHINE_HUB_SWITCH_WORDS_NODE.switchViewOf;
  var machineHubSwitchLineHtml = MACHINE_HUB_SWITCH_WORDS_NODE && MACHINE_HUB_SWITCH_WORDS_NODE.switchLineHtml, machineHubCoordinatorButtonHtml = MACHINE_HUB_SWITCH_WORDS_NODE && MACHINE_HUB_SWITCH_WORDS_NODE.coordinatorButtonHtml;
}
