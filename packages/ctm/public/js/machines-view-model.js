// public/js/machines-view-model.js — the Machines page brain:
// fleet states, per-machine status line, role chip, module API
// error text map.
//
// The PURE, DOM-free brain of the Machines page, shared by desktop
// (js/app/machines-page.js) and phone (/m/machines.js). It decides:
//   * the single fleet status sentence + at most one action
//   * each machine's ONE status line
//   * the role chip
//   * which card section each fact belongs in
//   * plain text for every server code the page can show.
//
// HOUSE PATTERN: a flat classic script, exactly like public/js/machine-hub-presenter.js — top-level
// declarations, no UMD wrapper. The public names are the globals (machinesViewModel
// machinesFleetStatus, machinesCardStatus, machinesRoleChip, machinesErrorText,
// MACHINES_SECTION_ORDER, FLEET_STATES, MACHINES_VIEW_MODEL); everything private carries the
// `machinesVm` prefix so nothing collides with another page global.
//
// It renders no HTML INTO the page and fetches NOTHING. It never reads a clock: `facts.now` is
// injected, and this module makes no clock call at all (asserted by reading this source in
// the test). adds two DOM seams, both injected by the page and never reached for on its own
// `machinesFleetMount(container, caps)` binds the surface's ONE delegated click listener, and
// `show-machine` scrolls/highlights through `caps.doc` + `caps.timers`. Every fact-presenter it
// needs is CALLED through the shipped machine-pool-shared.js / machine-hub-presenter.js (reused,
// never re-implemented) — see `machinesVmShared` / `machinesVmHubPresenter` below; both are classic
// scripts, so in the browser they are globals and in Node they are required.
//
// Loaded by public/index.html and public/m/index.html immediately after machine-pool-shared.js.
// The card HTML builders were moved out into public/js/machines-card-html.js, and the
// coordinator-switch half out into public/js/machines-switch-view.js. Both pages carry this script
// first, then the switch half, then the card builders — the tail of this file bridges the two halves.

// ── the reused presenters ───────────────────────────────────────────────────────────────────────
// Node: require the two shared modules once, guarded. Browser: they are already globals.
function machinesVmGlobal() {
  if (typeof window !== 'undefined' && window) return window;
  if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
  return null;
}

// Node only: LITERAL relative requires (the public runtime closure guard refuses a nonliteral
// loader such as require(name)); in the browser `module` is undefined and the globals are used.
// the trio lives in js/machine-access-shared.js, which both pages load AFTER this file, so every read resolves at CALL time (machinesVmPendingFn) — never here.
var machinesVmPoolModule = null, machinesVmHubModule = null, machinesVmPendingModule = null, machinesVmLabelModule = null; // moved pending trio (js/machine-access-shared.js): the ONE owner-label helper (js/core/machine-owner-label.js)
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machinesVmPoolModule = require('./machine-pool-shared.js'); } catch (e) { machinesVmPoolModule = null; /* expected: a bare harness without the shared presenter — callers degrade, never throw */ }
  try { machinesVmHubModule = require('./machine-hub-presenter.js'); } catch (e) { machinesVmHubModule = null; /* expected: a bare harness without the hub presenter — callers degrade to "Box" */ }
  try { machinesVmPendingModule = require('./machine-access-shared.js'); } catch (e) { machinesVmPendingModule = null; /* expected: a bare harness without the pending trio — callers degrade to no asks */ } try { machinesVmLabelModule = require('./core/machine-owner-label.js'); } catch (e) { machinesVmLabelModule = null; /* expected: a bare harness without the label helper — callers degrade to the row's own display name */ }
}

var machinesVmRoot = machinesVmGlobal();

/** A machine-pool-shared presenter (call, never copy). */
function machinesVmShared(name) {
  if (machinesVmPoolModule && typeof machinesVmPoolModule[name] === 'function') return machinesVmPoolModule[name];
  if (machinesVmRoot && typeof machinesVmRoot[name] === 'function') return machinesVmRoot[name];
  return null;
}

/** A machine-pool-shared constant (a number/string, not a function). */
function machinesVmSharedValue(name) {
  if (machinesVmPoolModule && machinesVmPoolModule[name] !== undefined) return machinesVmPoolModule[name];
  if (machinesVmRoot && machinesVmRoot[name] !== undefined) return machinesVmRoot[name];
  return undefined;
}

// a moved pending-trio function by name — module under Node, classic-script global in a page.
function machinesVmPendingFn(name) {
  var m = machinesVmPendingModule, g = machinesVmRoot;
  if (m && typeof m[name] === 'function') return m[name];
  return g && typeof g[name] === 'function' ? g[name] : null;
}

/** The hub presenter object (normalize/readiness). Null when unwired → callers degrade to "Box". */
function machinesVmHubPresenter() {
  if (machinesVmHubModule && typeof machinesVmHubModule.normalize === 'function') return machinesVmHubModule;
  var g = machinesVmRoot;
  if (g && g.MACHINE_HUB_PRESENTER && typeof g.MACHINE_HUB_PRESENTER.normalize === 'function') {
    return g.MACHINE_HUB_PRESENTER;
  }
  return null;
}

function machinesVmHubNormalize(raw, now) {
  var opts = { now: Number.isFinite(now) ? now : 0 };
  var api = machinesVmHubPresenter();
  if (api) return api.normalize(raw, opts);
  var g = machinesVmRoot;
  if (g && typeof g.machineHubNormalize === 'function') return g.machineHubNormalize(raw, opts);
  return null;
}

function machinesVmHubReadiness(view, now) {
  var opts = { now: Number.isFinite(now) ? now : 0 };
  var api = machinesVmHubPresenter();
  if (api && typeof api.readiness === 'function') return api.readiness(view, opts);
  var g = machinesVmRoot;
  if (g && typeof g.machineHubReadiness === 'function') return g.machineHubReadiness(view, opts);
  return null;
}

// ── small helpers ───────────────────────────────────────────────────────────────────────────────
function machinesVmIsRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function machinesVmText(value) {
  return String(value == null ? '' : value);
}

function machinesVmNum(value) {
  var n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function machinesVmRowName(row, fallback) {
  var r = row || {}, miss = machinesVmText(fallback).trim() || 'A machine', lib = machinesVmLabelModule || (machinesVmRoot && machinesVmRoot.CTMMachineLabel) || null; // one ladder, never an id
  return lib ? lib.nameOf(r, miss) : (machinesVmText(r.displayName) || machinesVmText(r.hostname)).trim() || miss;
}

function machinesVmAgo(at, now) {
  var fn = machinesVmShared('machineAgoText');
  if (fn) return fn(at, now);
  return 'recently'; // expected: machine-pool-shared.js missing in a bare harness
}

function machinesVmPct(value) {
  var fn = machinesVmShared('machineFormatPct');
  if (fn) return fn(value);
  return value == null || value === '' ? '' : Math.round(Number(value)) + '%';
}

/** A human byte size — machine-pool-shared's own presenter (called, never re-implemented). */
function machinesVmBytes(value) {
  var fn = machinesVmShared('machineFormatBytes');
  // machineFormatBytes answers '' for 0 (it also serves optional memory fields); a traffic
  // counter that IS zero must read "0 B", never as a blank after the colon.
  if (fn) return fn(value) || '0 B';
  return value == null ? '' : String(value);
}

function machinesVmPctOrDash(value) {
  var text = machinesVmPct(value);
  return text || '—';
}

function machinesVmMemPct(sample) {
  var fn = machinesVmShared('machineMemoryPct');
  if (fn) return fn(sample, []);
  return null;
}

// section titles, in the fixed order.
var MACHINES_SECTION_ORDER = Object.freeze(['details', 'agents', 'access', 'role']);
var MACHINES_VM_SECTION_TITLES = { details: 'Details', agents: 'Agents & skills', access: 'Access', role: 'Data & role' };

// state metadata. The test enumerates Object.keys(FLEET_STATES) and requires one fixture per
// key, so a new state without a fixture fails.
var FLEET_STATES = Object.freeze({
  'FS-1': Object.freeze({ id: 'FS-1', slug: 'alone', tone: 'muted', action: 'add' }),
  'FS-2': Object.freeze({ id: 'FS-2', slug: 'not-pooled', tone: 'warn', action: 'make-pool' }),
  'FS-3': Object.freeze({ id: 'FS-3', slug: 'no-main-machine', tone: 'warn', action: 'choose-main' }),
  'FS-4': Object.freeze({ id: 'FS-4', slug: 'healthy', tone: 'ok', action: null }),
  'FS-5': Object.freeze({ id: 'FS-5', slug: 'problem', tone: 'bad', action: 'show-machine' }),
  'FS-6': Object.freeze({ id: 'FS-6', slug: 'catching-up', tone: 'muted', action: null }),
  'FS-7': Object.freeze({ id: 'FS-7', slug: 'trust-not-set', tone: 'warn', action: 'trust-pool' }),
  // a coordinator switch is ACTIVE — the coordinator is moving. Muted tone: nothing is broken
  // the fleet is mid-handover, and the bar offers the one control the owner needs (show progress).
  'FS-8': Object.freeze({ id: 'FS-8', slug: 'switching', tone: 'muted', action: 'show-switch' }),
  // this Mac is AWAY — its
  // pool uplink to the coordinator is live (`selfHub.uplink.linked`) and no OTHER member answers
  // on this local network. Muted tone and no action button: nothing is broken (the coordinator is the
  // way in), and the bar itself links the coordinator's public origin.
  'FS-9': Object.freeze({ id: 'FS-9', slug: 'away', tone: 'muted', action: null }), 'FS-10': Object.freeze({ id: 'FS-10', slug: 'self-unreachable', tone: 'warn', action: null }), // this computer's own uplink is armed and cannot reach the coordinator — the bar says so (machinesFleetSelfDown)
});

// ── facts accessors ─────────────────────────────────────────────────────────────────────────────
function machinesVmRows(facts) {
  return Array.isArray(facts && facts.rows) ? facts.rows : [];
}

function machinesVmFactsPool(facts) {
  return machinesVmIsRecord(facts && facts.pool) ? facts.pool : null;
}

function machinesVmSelfHub(facts) {
  return machinesVmIsRecord(facts && facts.selfHub) ? facts.selfHub : null;
}

/**
 * the away-hub projection `GET /api/machines` carries under `selfHub.uplink`
 * (`{state, coordinatorId, coordinatorName, linked, openUrl}`, or null when this Mac runs no armed
 * uplink). Every page state that holds `selfHub` therefore holds it — no page reads it by hand.
 */
function machinesVmUplink(facts) {
  var selfHub = machinesVmSelfHub(facts);
  return machinesVmIsRecord(selfHub && selfHub.uplink) ? selfHub.uplink : null;
}

function machinesVmHasPool(pool) {
  return !!(pool && pool.hasPool === true);
}

function machinesVmPoolProblems(pool) {
  return Array.isArray(pool && pool.problems) ? pool.problems.map(machinesVmText).filter(Boolean) : [];
}

function machinesVmMembers(pool) {
  return Array.isArray(pool && pool.members) ? pool.members.filter(machinesVmIsRecord) : [];
}

function machinesVmPopulationConfigured(selfHub) {
  return !!(selfHub && machinesVmIsRecord(selfHub.population) && selfHub.population.configured === true);
}

function machinesVmSelfId(facts) {
  var self = machinesVmIsRecord(facts && facts.self) ? facts.self : null;
  if (self && self.instanceId) return machinesVmText(self.instanceId);
  var selfHub = machinesVmSelfHub(facts);
  return selfHub && selfHub.instanceId ? machinesVmText(selfHub.instanceId) : '';
}

function machinesVmSelfName(facts) {
  var self = machinesVmIsRecord(facts && facts.self) ? facts.self : null;
  var settings = self && machinesVmIsRecord(self.settings) ? self.settings : null;
  if (settings && settings.displayName) return machinesVmText(settings.displayName);
  var selfHub = machinesVmSelfHub(facts);
  return selfHub && selfHub.displayName ? machinesVmText(selfHub.displayName) : '';
}

/** The display name for a machine id, resolved through the pool members, then the rows, then self.
 *  The optional third argument replaces the 'A machine' miss text (two-argument calls are unchanged). */
function machinesVmNameForId(id, facts, fallback) {
  var miss = arguments.length > 2 ? machinesVmText(fallback) : 'A machine';
  var target = machinesVmText(id);
  if (!target) return miss;
  if (target === machinesVmSelfId(facts)) {
    var selfName = machinesVmSelfName(facts);
    if (selfName) return selfName;
  }
  var members = machinesVmMembers(machinesVmFactsPool(facts));
  for (var i = 0; i < members.length; i += 1) {
    if (machinesVmText(members[i].instanceId) === target && machinesVmText(members[i].name)) {
      return machinesVmText(members[i].name);
    }
  }
  var rows = machinesVmRows(facts);
  for (var j = 0; j < rows.length; j += 1) {
    if (machinesVmText(rows[j].instanceId) === target) return machinesVmRowName(rows[j], miss);
  }
  return miss;
}

/** The enabled-hub count: this machine when its role block says hub, plus every enabled hub row. */
function machinesVmEnabledHubCount(facts) {
  var now = machinesVmNum(facts && facts.now);
  var count = 0;
  var selfHub = machinesVmSelfHub(facts);
  var selfView = machinesVmHubNormalize(selfHub && selfHub.hub, now);
  if (selfView && selfView.enabled) count += 1;
  machinesVmRows(facts).forEach(function (row) {
    var view = machinesVmHubNormalize(row && row.hub, now);
    if (view && view.enabled) count += 1;
  });
  return count;
}

// ── fleet status ───────────────────────────────────────────────────────────────────────────
// the red bar is for a FRESH outage only. A machine gone longer than the window, or
// never seen, is no fleet issue — its card carries a quiet note. Window: the shared constant, 24 h.
function machinesVmStaleMs() {
  var v = machinesVmSharedValue('MACHINE_STALE_AFTER_MS');
  return typeof v === 'number' && v > 0 ? v : 24 * 3600 * 1000;
}
/** a row is stale when it is NOT reachable and was last seen 24 h ago, or never. */
function machinesVmIsStale(row, now) {
  if (machinesVmText(row && row.health) === 'reachable') return false;
  var at = machinesVmNum(row && row.lastSeenAt);
  return !at || machinesVmNum(now) - at >= machinesVmStaleMs();
}
/** a hidden machine is never a fleet issue — the picker's own predicate, one copy. */
function machinesVmRowHidden(row) {
  return !!(row && (row.hidden === 1 || row.hidden === true || Number(row.hidden) === 1));
}
// a member is stale by its own last-seen (ISO/epoch-ms) when it carries one, else by its
// row's rule; with neither it is NOT stale (no evidence of age, so the warning stays). A stale member is not a fresh outage, so it never reaches the bar.
function machinesVmMemberIsStale(member, facts) {
  var raw = member && member.lastSeenAt;
  var at = typeof raw === 'string' && raw && !/^\d+$/.test(raw) ? Date.parse(raw) : Number(raw);
  if (Number.isFinite(at) && at > 0) return machinesVmNum(facts && facts.now) - at >= machinesVmStaleMs();
  var rows = machinesVmRows(facts), id = machinesVmText(member && member.instanceId);
  var hit = rows.filter(function (r) { return machinesVmText(r && r.instanceId) === id; })[0];
  return hit ? machinesVmIsStale(hit, facts && facts.now) : false; // no evidence of age: keep the warning
}
/** a stale machine's quiet card note — its PT last-seen and the EXISTING Remove action. */
function machinesVmStaleNote(row, facts) {
  if (!machinesVmIsStale(row, facts && facts.now)) return null;
  // 's ONE formatter moved to public/js/machines-replicas-view.js (loaded right after this file)
  // read back AT CALL time, so a realm without that script degrades to the plain "Never connected." line.
  var when = machinesSwitchCall('machinesVmPacificTime', machinesVmNum(row && row.lastSeenAt), '');
  return { text: when ? 'Not seen since ' + when + '. Remove it if it\'s gone for good.' : 'Never connected. Remove it if you don\'t need it.', action: 'remove' };
}

// The three benign member codes never make (a pool where this Mac has not trusted yet, or a
// legacy row that has not joined, or a rotation still in flight is not a "problem").
var MACHINES_VM_BENIGN_MEMBER_PROBLEMS = ['trust_not_set', 'legacy_not_in_pool', 'rotation_waiting'];

function machinesVmMemberProblemIssues(pool, facts) {
  var issues = [];
  machinesVmMembers(pool).forEach(function (member) {
    var problems = Array.isArray(member.problems) ? member.problems : [];
    problems.forEach(function (code) {
      var c = machinesVmText(code);
      if (!c || MACHINES_VM_BENIGN_MEMBER_PROBLEMS.indexOf(c) >= 0) return;
      if (machinesVmMemberIsStale(member, facts)) return; // a stale member is not a fresh outage
      issues.push({ rank: 2, kind: 'member', code: c, member: member });
    });
  });
  return issues;
}

/**
 * 's issue list, worst first. Rank: 0 an unreachable row, 1 an expired rotation, 2 any other
 * member problem. "Worst first" is not pinned by beyond the two worked examples, so the order
 * follows the condition list itself (row health, then pool problems, then member problems).
 * a stale or hidden row is skipped — the bar is for a fresh outage only.
 */
function machinesVmFleetIssues(facts) {
  var pool = machinesVmFactsPool(facts);
  var issues = [];
  machinesVmRows(facts).forEach(function (row) {
    if (machinesVmRowHidden(row) || machinesVmIsStale(row, facts && facts.now)) return;
    if (machinesVmText(row && row.health) !== 'reachable') issues.push({ rank: machinesVmNum(machinesSwitchCall('machinesFleetRowRank', { row: row }, 0)), kind: 'row', row: row }); // 0 = a machine the count may include, 0.5 = a placeholder that only rides the sentence
  });
  if (machinesVmPoolProblems(pool).indexOf('rotation_window_expired') >= 0) issues.push({ rank: 1, kind: 'rotation' });
  issues = issues.concat(machinesVmMemberProblemIssues(pool, facts));
  return issues.sort(function (a, b) { return a.rank - b.rank; });
}

function machinesVmLastSeenSuffix(row, now) {
  var at = Number(row && row.lastSeenAt);
  if (!at) return '';
  return ' · last seen ' + machinesVmAgo(at, now);
}

function machinesVmAwayFix(awayReason) {
  if (awayReason === 'no_away_path') {
    return 'set up an away path on this computer — see Technical details in Fleet settings';
  }
  if (awayReason === 'away_path_down') {
    return "the away path is set up, but this machine's tunnel or forward is down";
  }
  return '';
}

function machinesVmFs5(issue, issues, facts) {
  var action = null;
  var sentence = '';
  var explain = '';
  if (issue.kind === 'rotation') {
    var secret = machinesVmFactsPool(facts) && machinesVmFactsPool(facts).secret;
    var waiting = Array.isArray(secret && secret.waiting) ? secret.waiting : [];
    var name = waiting.length ? machinesVmNameForId(waiting[0], facts) : 'A machine';
    sentence = name + ' missed the new pool key';
    explain = 'Pair it again to bring it back.';
    action = { id: 'pair-again', label: 'Pair ' + name + ' again', machineId: machinesVmText(waiting[0]) };
  } else if (issue.kind === 'member') {
    var memberName = machinesVmText(issue.member.name) || machinesVmNameForId(issue.member.instanceId, facts);
    sentence = memberName + ' — ' + machinesErrorText(issue.code);
    explain = machinesSwitchCall('machinesFleetAwayFix', { awayReason: issue.member.awayReason, facts: facts }, machinesVmAwayFix(issue.member.awayReason)); // an outbound-only computer gets FS-9's words, never "set up an away path"
    action = { id: 'show-machine', label: 'Show ' + memberName, machineId: machinesVmText(issue.member.instanceId) };
  } else {
    var rowName = machinesVmRowName(issue.row, 'A machine');
    sentence = rowName + ' is not reachable' + machinesVmLastSeenSuffix(issue.row, facts && facts.now);
    explain = machinesSwitchCall('machinesFleetAwayFix', { awayReason: issue.row && issue.row.awayReason, facts: facts }, machinesVmAwayFix(issue.row && issue.row.awayReason)); // see the member branch
    action = { id: 'show-machine', label: 'Show ' + rowName, machineId: machinesVmText(issue.row && issue.row.instanceId) };
  }
  var list = Array.isArray(issues) ? issues : machinesVmFleetIssues(facts);
  var more = machinesSwitchCall('machinesFleetMoreCount', { issues: list }, null); if (more == null) more = list.length; if (more > 1) sentence += ' · +' + (more - 1) + ' more'; // machines only — seeds, ghosts, rotations and member problems never inflate the number
  return { state: 'FS-5', tone: 'bad', sentence: sentence, explain: explain, action: action, dismissKey: machinesVmText(machinesSwitchCall('machinesFleetIssuesKey', { issues: list }, '')) }; // the ONE dismissable fleet warning, keyed on its own issue set
}

/**
 * the coordinator's public origin as the bar's ONE link — `http:`/`https:`
 * only, and anything else (a `javascript:`/`data:` url, an empty one) renders NO link at all. The
 * label is the origin itself: it is what the owner copies, and it invents no second vocabulary.
 */
function machinesVmFleetLink(url) {
  var raw = machinesVmText(url);
  return /^https?:\/\//i.test(raw) ? { href: raw, label: raw } : null;
}

/**
 * the owner's host from the `/api/owner-presence` body — the active surface's own
 * `machine` — and ONLY while that surface is non-stale, i.e. `confidence !== 'stale'` (its
 * `CONFIDENCE` is `local|fresh|stale`; states the same predicate as "confidence ≠ 'stale'").
 * Absent, stale or disabled presence answers '' and the caller keeps today's rule — presence is
 * advisory, never a gate. PURE: no fetch and no clock; staleness is the body's own word.
 */
function machinesVmOwnerHost(facts) {
  var presence = machinesVmIsRecord(facts && facts.ownerPresence) ? facts.ownerPresence : null;
  var active = presence && machinesVmIsRecord(presence.active) ? presence.active : null;
  if (!active || machinesVmText(active.confidence) === 'stale') return '';
  var machine = machinesVmIsRecord(active.machine) ? active.machine : null;
  var lib = machinesVmLabelModule || (machinesVmRoot && machinesVmRoot.CTMMachineLabel), named = machine && lib ? lib.nameOf(machine, '') : machinesVmText(machine && machine.displayName);
  return machinesVmText(named).trim(); // the OWNER's name for that machine, never its id; a row that carries no name at all yields '' — the caller's own "away" sentence, not a made-up word
}

/**
 * or null. It applies exactly when this Mac's own uplink to the
 * coordinator is LINKED (the coordinator really holds a link over it — 's signal, not "my dial
 * loop is running") and no member row OTHER than the coordinator is reachable over a local network.
 * The coordinator's own row is excluded on purpose: it is reached over the uplink, so its
 * reachability says nothing about whether the owner is away. A row reachable through the relay, a
 * forward or a reach link is NOT "on your network" and never cancels the banner.
 */
function machinesVmAwayStatus(facts) {
  var uplink = machinesVmUplink(facts);
  if (!uplink || uplink.linked !== true) return null;
  var coordinatorId = machinesVmText(uplink.coordinatorId);
  var onLan = machinesVmRows(facts).some(function (row) {
    return machinesVmText(row && row.instanceId) !== coordinatorId
      && machinesVmText(row && row.health) === 'reachable'
      && machinesVmText(row && row.lastProbePath && row.lastProbePath.kind) === 'local_network';
  });
  if (onLan) return null;
  var name = machinesVmText(uplink.coordinatorName);
  var host = machinesVmOwnerHost(facts);
  return {
    state: 'FS-9',
    tone: 'muted',
    sentence: (host ? "You're on " + host : "You're away from your machines") + ' — open them through ' + (name || 'the coordinator'),
    explain: '',
    action: null,
    link: machinesVmFleetLink(uplink.openUrl),
  };
}

function machinesVmFs3Explain(facts) {
  if (machinesVmEnabledHubCount(facts) >= 2) return 'Two machines can collect shared history — pick one.';
  return 'Finish setup to start sharing history.';
}

function machinesVmObservedReason(facts) {
  var view = machinesVmHubNormalize(machinesVmSelfHub(facts) && machinesVmSelfHub(facts).hub, machinesVmNum(facts && facts.now));
  if (view && view.observed && view.observed.reason) return machinesVmText(view.observed.reason);
  return '';
}

function machinesFleetStatus(facts) {
  var f = machinesVmIsRecord(facts) ? facts : {};
  var pool = machinesVmFactsPool(f);
  var rows = machinesVmRows(f).filter(function (r) { return !machinesVmIsStale(r, f.now); }); // count live machines only
  var hasPool = machinesVmHasPool(pool);
  var problems = machinesVmPoolProblems(pool);

  // FIRST, ahead of — an away hub's unreachable members are
  // explained by being away. It can only fire when the uplink is LINKED (this Mac holds a pool
  // assignment and its coordinator answers), so it never masks a broken pool/assignment/trust state.
  var away = machinesVmAwayStatus(f);
  // any unreachable row, an expired rotation, or a non-benign member problem.
  var fleetIssues = machinesVmFleetIssues(f); var selfDown = machinesSwitchCall('machinesFleetSelfDown', { facts: f, now: f.now }, null); // THIS computer's own outage, ahead of every remote-read story below
  // a switch in flight outranks the setup states below, never.
  var fs8 = machinesSwitchCall('machinesSwitchFleetStatus', f, null);
  var primary = selfDown || away || (fleetIssues.length ? machinesVmFs5(fleetIssues[0], fleetIssues, f) : fs8); // this computer's own outage is what makes the others look unreachable
  if (primary) {
    // the switch banner is never displaced by — the rest ride along on `also`.
    var rest = [];
    if (fs8 && primary !== fs8) rest.push(fs8);
    if (selfDown && fleetIssues.length) rest.push(machinesVmFs5(fleetIssues[0], fleetIssues, f)); // the fleet's own issues still ride the self-outage bar (its ONE control is the FS-5 entry's)
    if (rest.length) primary.also = rest;
    return primary;
  }

  // alone.
  if (rows.length === 0) {
    return {
      state: 'FS-1',
      tone: 'muted',
      sentence: 'Only this computer so far',
      explain: 'Add another computer to start sessions on it from here.',
      action: { id: 'add', label: 'Add a machine' },
    };
  }

  // connected, not pooled. It counts the OTHER machines ("1 machine connected").
  if (!hasPool) {
    var hubName = machinesVmSelfName(f) || 'this computer';
    return {
      state: 'FS-2',
      tone: 'warn',
      sentence: rows.length + ' machine' + (rows.length === 1 ? '' : 's') + ' connected · not a pool yet',
      explain: 'A pool lets ' + hubName + ' keep shared history and memory for every machine. '
        + 'Your sessions already show either way.',
      action: { id: 'make-pool', label: 'Make these a pool' },
    };
  }

  // pooled, main machine not set.
  if (!machinesVmPopulationConfigured(machinesVmSelfHub(f))) {
    var twoHubs = machinesVmEnabledHubCount(f) >= 2;
    return {
      state: 'FS-3',
      tone: 'warn',
      sentence: 'No coordinator chosen yet',
      explain: machinesVmFs3Explain(f),
      action: twoHubs
        ? { id: 'choose-main', label: 'Choose the main machine' }
        : { id: 'finish-setup', label: 'Finish setup' },
    };
  }

  // pooled, this Mac does not trust the pool yet.
  var trustUnset = machinesVmMembers(pool).some(function (member) {
    return (Array.isArray(member.problems) ? member.problems : []).indexOf('trust_not_set') >= 0;
  });
  if (trustUnset) {
    return {
      state: 'FS-7',
      tone: 'warn',
      sentence: "Pooled · this computer doesn't trust the pool yet",
      explain: 'Until it does, each machine asks before connecting.',
      action: { id: 'trust-pool', label: 'Trust my pool' },
    };
  }

  // pooled, catching up (or a rotation still in flight). The readiness view is judged against
  // the INJECTED clock, exactly like every other normalize call here.
  var rotating = problems.indexOf('rotation_waiting') >= 0;
  var reason = machinesVmObservedReason(f);
  var view = machinesVmHubNormalize(machinesVmSelfHub(f) && machinesVmSelfHub(f).hub, machinesVmNum(f.now));
  var ready = !!(view && view.observed && view.observed.ready === true);
  if (rotating || (ready !== true && reason !== 'setup_required')) {
    if (rotating) {
      var secret = machinesVmIsRecord(machinesVmFactsPool(f).secret) ? machinesVmFactsPool(f).secret : {};
      var n = Math.max(0, machinesVmNum(secret.of) - machinesVmNum(secret.converged));
      return {
        state: 'FS-6',
        tone: 'muted',
        sentence: 'Pooled · ' + n + ' machine' + (n === 1 ? '' : 's') + ' still picking up the new pool key',
        explain: 'A sleeping machine catches up when it wakes.',
        action: null,
      };
    }
    var mainName = machinesSwitchCall('machinesVmMainMachineName', f, ''); // the banner names the machine
    // ONE line — the catch-up reasons word out to this sentence's own tail, so no `explain`.
    return {
      state: 'FS-6',
      tone: 'muted',
      sentence: mainName ? 'Catching up on shared history from ' + mainName : 'Catching up on shared history',
      action: null,
    };
  }

  // healthy. "All N machines connected" counts EVERY machine, this Mac included: a hub with one
  // box reads "All 2 machines connected" (the fleet is the hub plus its boxes).
  var total = rows.length + 1;
  var main = machinesSwitchCall('machinesVmMainMachineName', f, '') || 'this computer';
  return {
    state: 'FS-4',
    tone: 'ok',
    sentence: 'All ' + total + ' machine' + (total === 1 ? '' : 's') + ' connected · '
      + main + ' keeps shared history',
    explain: '',
    action: null,
  };
}

// ── the ONE role sentence ──────────────────────────────────────────────────────
// The WORDS live in the presenter (`machineHubRoleSentence`); the page's own facts — WHO the
// coordinator/backup are (`machinesVmCoordinatorIds`) and what the coordinator is called — are
// resolved here. The inline tail below serves a presenter-less realm.
//
// `row` is the /api/machines row the sentence is for, when the caller has it. It is read for ONE
// thing: whether this hub has ever read that box's manifest (`machinesVmRowProbed`). A row that has
// published nothing yet is not an OLD VERSION — it is a row nobody has read, and saying "older
// version" about it was a claim the hub could not support.
function machinesVmRoleSentence(instanceId, hubView, facts, now, row) {
  var ids = machinesSwitchCall('machinesVmCoordinatorIds', facts, []);
  var coordinatorId = ids.length ? machinesVmText(ids[0]) : '';
  var backupId = ids.length > 1 ? machinesVmText(ids[1]) : '';
  var self = machinesVmText(instanceId);
  // mid-switch the TARGET's role sentence says the step, not "ready to take over".
  var switchView = machinesSwitchCall('machinesSwitchView', facts, null);
  var opts = {
    isCoordinator: !!coordinatorId && coordinatorId === self,
    isBackup: !!backupId && backupId === self,
    coordinatorName: coordinatorId ? machinesVmNameForId(coordinatorId, facts) : '',
    switchStep: switchView && switchView.active && machinesVmText(switchView.targetId) === self ? machinesSwitchCall('machinesVmSwitchStepNumber', switchView, null) : null,
    probed: machinesVmRowProbed(row),
  };
  // An already-normalized hub view (a boolean `present`) is used as-is; a raw block is normalized.
  var hub = hubView && typeof hubView.present === 'boolean' ? hubView : machinesVmHubNormalize(hubView, now);
  var api = machinesVmHubPresenter();
  if (api && typeof api.roleSentence === 'function') return api.roleSentence(hub, opts);
  if (!hub || !hub.present || hub.malformed || hub.capability !== 'hub-role-v1') {
    return opts.probed === false ? 'Box — not read yet' : 'Box (older version — update to change its role)';
  }
  if (opts.isCoordinator) return 'Coordinator — phones and away machines connect here';
  if (opts.isBackup) return 'Backup — keeps a copy, ready to take over';
  if (hub.enabled) return 'Access hub — shows every machine\'s sessions';
  return 'Box — runs sessions; reached through ' + (opts.coordinatorName || 'this hub');
}

/**
 * Has this hub ever read the row's manifest? The ONE marker set is the row's own: `hostname`, `build`
 * and the hub block are all published BY the manifest (a failed probe keeps the previous blocks and a
 * row never probed has none of them), and `stats` is the host sample read on the same tick. A row with
 * none of them is a registry placeholder — a seeded peer, or a reach-link row — not an old build.
 *
 * a SEEDED stats block is the
 * server's persisted copy (`stats.seeded === true`, lib/machine-registry/parts/02-agent-capability.js),
 * carried until a live read replaces it — it is not a read this hub performed, so it does not count.
 * Counting it called a row whose manifest was never fetched "an older version".
 *
 * A caller with no row to judge (the self card, a caller passing an already-normalized hub view) is
 * never told "not read yet": it did not say, so the sentence keeps its published-role wording.
 */
function machinesVmRowProbed(row) {
  if (!row) return true;
  if (row.hub) return true;
  if (machinesVmText(row.hostname)) return true;
  if (row.build) return true;
  if (row.stats && row.stats.seeded !== true) return true;
  return false;
}

/** The chip's own short word: the role sentence up to its " — " (or its "(older version)" aside). */
function machinesVmRoleShort(role) {
  var text = machinesVmText(role);
  var dash = text.indexOf(' — ');
  var paren = text.indexOf(' (');
  var at = paren !== -1 && (dash === -1 || paren < dash) ? paren : dash;
  return at === -1 ? text : text.slice(0, at);
}

// ── per-machine status line ────────────────────────────────────────────────────────────────
function machinesVmPendingCount(facts, id) {
  var pending = facts && machinesVmIsRecord(facts.pending) ? facts.pending : null;
  if (!pending) return 0;
  return Math.max(0, machinesVmNum(pending[machinesVmText(id)]));
}

function machinesVmPendingFor(row, facts) {
  return machinesVmPendingCount(facts, row && row.instanceId);
}

/**
 * is this pending row a BROWSER ask? The same rule the card's own router uses
 * (`hubBridgeIsBrowserAsk`, machine-pool-hub-bridge.js) — read through the shared module, with a local
 * mirror so a bare realm still counts them.
 */
function machinesVmBrowserAsk(row) {
  var shared = machinesVmShared('hubBridgeIsBrowserAsk');
  if (shared) return shared(row) === true;
  var r = row || {};
  return String(r.kind || '') === 'browser' || (String(r.tier || '') === 'browser' && !!String(r.origin || ''));
}

/** the browser asks per machine — what the card's status line counts ("1 browser request waiting"). */
function machinesVmBrowserPendingCounts(rows) {
  var counts = {};
  if (!Array.isArray(rows)) return counts;
  for (var i = 0; i < rows.length; i += 1) {
    if (!machinesVmBrowserAsk(rows[i])) continue;
    var id = machinesVmText(rows[i] && rows[i].machineId);
    if (id.lastIndexOf('->') !== -1) id = id.slice(id.lastIndexOf('->') + 2); // a pair counts at its target
    if (!id) continue;
    counts[id] = (Object.prototype.hasOwnProperty.call(counts, id) ? counts[id] : 0) + 1;
  }
  return counts;
}

/** this machine's own browser asks, from the facts. */
function machinesVmBrowserPendingFor(row, facts) {
  var pending = facts && machinesVmIsRecord(facts.pendingBrowser) ? facts.pendingBrowser : null;
  if (!pending) return 0;
  return Math.max(0, machinesVmNum(pending[machinesVmText(row && row.instanceId)]));
}

/**
 * the raw pending rows, grouped by the machine they are asked OF (a pair key
 * counts at its target). The card carries its own group, so the "Waiting for you" region renders
 * WITHOUT either page having to thread the rows through its own markup — `machinesFleetFacts` already
 * reads `state.accessPending` on both surfaces.
 */
function machinesVmAsksByMachine(rows) {
  var map = {};
  if (!Array.isArray(rows)) return map;
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i];
    if (!row) continue;
    var id = machinesVmText(row.machineId);
    if (id.lastIndexOf('->') !== -1) id = id.slice(id.lastIndexOf('->') + 2);
    if (!id) continue;
    if (!Object.prototype.hasOwnProperty.call(map, id)) map[id] = [];
    map[id].push(row);
  }
  return map;
}

/** THIS card's own pending asks, out of the grouped facts (never a shared array). */
function machinesVmAsksFor(facts, id) {
  var map = facts && machinesVmIsRecord(facts.asks) ? facts.asks : null;
  var key = machinesVmText(id);
  var list = map && key && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  return Array.isArray(list) ? list : [];
}

function machinesVmNeedsYou(row) {
  var sample = row && row.stats && machinesVmIsRecord(row.stats.sample) ? row.stats.sample : null;
  var tasks = sample && machinesVmIsRecord(sample.tasks) ? sample.tasks : null;
  return tasks ? Math.max(0, machinesVmNum(tasks.needsYou)) : 0;
}

function machinesVmSignedOutAgent(row) {
  var agents = row && machinesVmIsRecord(row.agents) ? row.agents : null;
  if (!agents) return '';
  if (agents.claude === 'signed_out') return 'Claude';
  if (agents.codex === 'signed_out') return 'Codex';
  return '';
}

/** A fleet line's text with the build sha removed ("machineFleetLine(m) without the sha"). */
function machinesVmStripSha(text) {
  return machinesVmText(text)
    .replace(/\s*·\s*[0-9a-fA-F]{7}\b/g, '')
    .replace(/\b[0-9a-fA-F]{7}\b/g, 'the new build')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// how long a box may hold commits that never
// reached origin before its card says so (rung 5b below). The hub's own fleet row carries the count
// and the oldest age (lib/fleet-hub.js fleetRowFor → row.fleet.stranded).
var MACHINES_VM_STRANDED_WARN_MS = 2 * 3600000;

function machinesCardStatus(row, facts) {
  var f = machinesVmIsRecord(facts) ? facts : {};
  var now = machinesVmNum(f.now);
  var r = machinesVmIsRecord(row) ? row : {};
  // 1. Not reachable.
  if (machinesVmText(r.health || 'unknown') !== 'reachable') {
    var text = 'Not reachable' + machinesSwitchCall('machinesFleetCardSelfPrefix', { facts: f, now: now }, '') + machinesVmLastSeenSuffix(r, now) + machinesSwitchCall('machinesFleetCardStatsSuffix', { row: r, now: now }, ''); // the frozen stats' own age, and "from this computer" while THIS computer is the one cut off
    var fix = machinesSwitchCall('machinesFleetAwayFix', { awayReason: r.awayReason, facts: f }, machinesVmAwayFix(r.awayReason)); // one sentence of advice for this row's away path
    if (fix) text += ' — ' + fix;
    return { text: text, tone: 'bad', section: 'details' };
  }
  // 1b. Reachable, but this coordinator's interest lane to the box keeps failing:
  //     the registry probe dials through the pinned
  //     fetch and reports the row reachable, while the population runtime's own attempt log shows the
  //     last >=3 interests to it failed — so a green card is no longer a lie.
  //     row.coordinatorSync = { ok, code, consecutiveFailures, at } from lib/api/machines/parts/
  //     01-self-hub.js; absent = this box has no verdict (a box that runs no rounds).
  //     the sentence is the switch half's own map for the code; the raw code rides `code`.
  var sync = machinesVmIsRecord(r.coordinatorSync) ? r.coordinatorSync : null;
  if (machinesVmText(r.health) === 'reachable' && sync && machinesVmNum(sync.consecutiveFailures) >= 3) {
    return {
      text: machinesSwitchCall('machinesVmSyncText', { row: r, facts: f, code: sync.code }, 'Reachable, but coordinator sync keeps failing. It retries on its own.'),
      tone: 'warn',
      section: 'details',
      code: machinesVmText(sync.code),
    };
  }
  // 2. A pending browser ask — it leads the card in the "Waiting for you" region.
  var browserAsks = machinesVmBrowserPendingFor(r, f);
  if (browserAsks > 0) {
    return {
      text: browserAsks + ' browser request' + (browserAsks === 1 ? '' : 's') + ' waiting',
      tone: 'warn',
      section: '',
    };
  }
  // 2b. A pending read/exec ask — that one is answered in Access.
  if (machinesVmPendingFor(r, f) > 0) {
    return { text: 'Wants to use this computer — review in Access', tone: 'warn', section: 'access' };
  }
  // 3. Sessions that need the owner ("1 session needs you" / "N sessions need you").
  var needsYou = machinesVmNeedsYou(r);
  if (needsYou > 0) {
    return {
      text: needsYou + (needsYou === 1 ? ' session needs you' : ' sessions need you'),
      tone: 'warn',
      section: '',
    };
  }
  // 4. An agent signed out.
  var agent = machinesVmSignedOutAgent(r);
  if (agent) {
    return { text: agent + ' is signed out — sign in under Agents & skills', tone: 'warn', section: 'agents' };
  }
  // 5. A fleet update failing or behind (no sha in the visible text).
  var fleetLine = machinesVmShared('machineFleetLine');
  var line = fleetLine ? fleetLine(r) : null;
  if (line && (line.tone === 'warn' || line.tone === 'pending')) {
    return { text: machinesVmStripSha(line.text), tone: line.tone, section: 'details' };
  }
  // 5b. Commits on this box that never reached origin.
  //     row.fleet.stranded = { count, oldestAgeMs } from lib/fleet-hub.js fleetRowFor; null = unknown.
  var stranded = machinesVmIsRecord(r.fleet) && machinesVmIsRecord(r.fleet.stranded) ? r.fleet.stranded : null;
  var strandedCount = stranded ? machinesVmNum(stranded.count) : 0;
  var strandedAgeMs = stranded ? machinesVmNum(stranded.oldestAgeMs) : 0;
  if (strandedCount > 0 && strandedAgeMs > MACHINES_VM_STRANDED_WARN_MS) {
    return {
      text: strandedCount + ' commit' + (strandedCount === 1 ? '' : 's') + ' not on origin for ' + Math.floor(strandedAgeMs / 3600000) + 'h',
      tone: 'warn',
      section: 'details',
    };
  }
  // 6. Stats stale. The one shared window (MACHINE_STATS_STALE_MS), 6b reads the same value.
  var statsAt = Number(r.stats && r.stats.checkedAt) || 0;
  var staleMs = machinesVmNum(machinesVmSharedValue('MACHINE_STATS_STALE_MS')) || 3 * 60000;
  if (statsAt > 0 && now - statsAt > staleMs) {
    return { text: 'Showing stats from ' + machinesVmAgo(statsAt, now), tone: 'muted', section: 'details' };
  }
  // 6b. Reachable but unprobed inside the window — a label only, never "Online".
  var seenAt = machinesVmNum(r.lastSeenAt);
  if (seenAt > 0 && now - seenAt > staleMs) {
    return { text: 'Not checked for ' + machinesVmAgo(seenAt, now).replace(/ ago$/, ''), tone: 'warn', section: 'details' };
  }
  // 7. Otherwise online — unless the row's own sync verdict has a line: its build-family pause or its conversation-leg window exclusion, told apart by the shared presenter, never here.
  var seen = r.lastSeenAt ? machinesVmAgo(r.lastSeenAt, now) : '', paused = machinesVmShared('machineMemorySyncPausedStatus');
  var online = seen && seen !== 'never seen' ? 'Online · seen ' + seen : 'Online · seen just now';
  return (paused && paused(r)) || { text: online, tone: 'ok', section: '' };
}

// ── role chip (the chip is the role sentence's own word, toned by readiness) ─────
function machinesRoleChip(hubView, opts) {
  var options = opts || {};
  var now = Number.isFinite(options.now) ? options.now : 0;
  // An already-normalized hub view (has a boolean `present`) is used as-is; a raw hub block is
  // normalized with the injected clock so its observed freshness is judged against `now`.
  var hub = hubView && typeof hubView.present === 'boolean' ? hubView : machinesVmHubNormalize(hubView, now);
  var role = machinesVmRoleSentence(options.instanceId, hub, options.facts, now, options.row);
  var readiness = machinesVmHubReadiness(hub, now);
  return { text: machinesVmRoleShort(role), tone: readiness && readiness.tone ? machinesVmText(readiness.tone) : 'muted' };
}

// ── plain-language map ─────────────────────────────────────────────────────────────────────
// Every code the page can show: the list, plus every code the raw-code sites can emit
// (machines-page.js:266,633,871,1027,1035,1077,1098,1182,1183,2239,2272,2335,2355,2373 and
// machine-hub-presenter.js:415,815), plus the pool member problems lib/pool-status.js reports.
var MACHINES_VM_ERROR_TEXT = Object.freeze({
  // the one plain vocabulary for the hub readiness reasons.
  setup_required: 'No coordinator chosen yet — pick one with "Make coordinator"',
  coordinator_unreachable: "Can't reach the coordinator right now",
  catalog_pending: 'Still getting the session list',
  // route a hub readiness REASON through this map, and the live readiness
  // vocabulary is lib/hub-role-lifecycle.js OBSERVED_REASONS: the two data-copy reasons below are
  // benign "still working" states, so without an entry they would render the failure default.
  data_setup_required: 'Shared history copies are not set up yet',
  data_catching_up: 'Catching up on shared history',
  native_catching_up: 'Catching up on shared history',
  owner_channel_required: 'This needs to be done on that machine — open its CTM page',
  population_revision_conflict: 'Someone changed this a moment ago — reload and try again',
  role_revision_conflict: 'The hub setting changed a moment ago — reload and try again',
  preflight_stale: 'That preview expired — click Preview again',
  migration_required: 'Already set to another machine',
  display_name_too_long: 'That name is too long (80 characters max)',
  machines_unavailable: "Couldn't load the machine list — retrying",
  hub_bridge_unavailable: "Couldn't load access settings — retrying",
  pairing_code_invalid: 'A code is 8 letters, like ABCD-EFGH',
  pairing_string_invalid: "That doesn't look like a pairing code",
  address_required: 'Enter the machine address, like http://host:port',
  trust_not_set: "This computer doesn't trust the pool yet",
  legacy_not_in_pool: 'Connected, not in the pool yet',
  rotation_waiting: 'Still picking up the new pool key',
  rotation_window_expired: 'Missed the new pool key — pair it again',
  pool_member_exists: 'Already in another pool',
  pool_easy_disabled: 'Pool setup is turned off on this machine',
  no_route: 'No way to reach it from here',
  unreachable: 'Not reachable right now',
  sign_in_origin_unavailable: "That machine has no phone address — sign in from the desktop page",
  sign_in_unavailable: "Couldn't start sign-in — try again",
  machine_self_failed: "Couldn't save this machine's settings — try again",
  machine_remove_failed: "Couldn't remove that machine — try again",
  pool_leave_failed: "Couldn't leave the pool — try again",
  trust_write_failed: "Couldn't save that access setting — try again",
  grant_failed: "Couldn't grant access — try again",
  deny_failed: "Couldn't deny that request — try again",
  revoke_failed: "Couldn't revoke access — try again",
  // the codes the desktop page, the hub presenter/controls and the reach file can show
  // once every visible site is routed through this map.
  machine_unreachable: "That machine can't be reached right now",
  pending_not_found: 'That request is already answered — reload to see the current list',
  hub_grant_denied: "That machine didn't allow access — try again",
  trust_invalid: "That setting isn't valid — pick one of the offered options",
  pairing_offer_failed: "Couldn't make a code — try again",
  machine_pair_failed: "Couldn't pair that machine — try again",
  pool_adopt_failed: "Couldn't make the pool",
  reach_revoke_failed: "Couldn't revoke that access — try again",
  reach_forget_failed: "Couldn't forget that link — try again",
  plugin_send_failed: "Couldn't save which plugins this machine gets — try again", dial_failed: "the connection didn't come up", no_dialer: 'no way out from here', no_self_id: "this computer's own identity isn't ready", attach_refused: 'the coordinator refused the connection', announce_refused: 'the coordinator refused the announcement', stop_failed: "the uplink couldn't stop cleanly", // the pool uplink's own causes (lib/pool-uplink.js `lastError`) in plain words — FS-10 says WHY without a raw code
});

var MACHINES_VM_ERROR_DEFAULT = 'Something went wrong — details in Fleet settings › Technical details';
// a visible string never carries a raw server code.
var MACHINES_VM_RAW_CODE_RE = /\b[a-z]+(_[a-z0-9]+)+\b/;

/**
 * Plain text for a server code. A known code maps to its sentence; an unknown code returns `fallback`
 * when that fallback is itself plain, else the default. The returned text NEVER matches the
 * raw-code pattern, on either path.
 */
function machinesErrorText(code, fallback) {
  var key = machinesVmText(code).trim().split(/[:\s]/)[0];
  if (Object.prototype.hasOwnProperty.call(MACHINES_VM_ERROR_TEXT, key)) return MACHINES_VM_ERROR_TEXT[key];
  var fb = typeof fallback === 'string' ? fallback.trim() : '';
  if (fb && !MACHINES_VM_RAW_CODE_RE.test(fb)) return fb;
  return MACHINES_VM_ERROR_DEFAULT;
}

// ── the fleet bar ──────────────────────────────────────────────────────────────
// ONE bar markup for both surfaces; the class map is the only per-surface difference (the same
// pattern machine-pool-shared.js uses for the access block). Desktop is the default.
var MACHINES_FLEET_CLASSES = Object.freeze({
  bar: 'mpc-fleet-bar',
  sentence: 'mpc-fleet-sentence',
  explain: 'mpc-fleet-explain',
  action: 'mpc-btn mpc-primary mpc-fleet-action',
  highlight: 'mpc-fleet-highlight',
  // the away banner's optional link. ONE token on both surfaces — the phone's own sheet
  // styles this same class inside its machines card (public/m/app.css), so no new CSS is needed.
  link: 'mpc-fleet-link',
});
var MACHINES_FLEET_CLASSES_PHONE = Object.freeze({
  bar: 'mp-fleet-bar',
  sentence: 'mp-fleet-sentence',
  explain: 'mp-fleet-explain',
  action: 'mp-btn mp-primary mp-fleet-action',
  highlight: 'mp-fleet-highlight',
  link: 'mpc-fleet-link',
});

/** The surface's own escaper (machine-pool-shared's), with the same map as a bare-realm fallback. */
function machinesVmEscape() {
  var fn = machinesVmShared('machineEscape');
  if (fn) return fn;
  return function (value) {
    return machinesVmText(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  };
}

/**
 * The fleet status bar: one container (`data-fleet-state` / `data-tone`), the sentence, the optional
 * explain line, the optional link (the away banner — already scheme-checked by
 * `machinesVmFleetLink`, escaped here like every other value), and — when the state offers one — exactly
 * ONE action button. The button is NEVER `disabled` in this markup: require the state's own
 * control to be enabled (the only disabled moment is while `make-pool` runs).
 */
function machinesFleetBarHtml(fleet, classes) {
  var f = machinesVmIsRecord(fleet) ? fleet : {}; if (machinesSwitchCall('machinesFleetBarHidden', { fleet: f }, false) === true) return ''; // the owner dismissed THIS issue set — the bar paints nothing until the set changes
  var c = machinesVmIsRecord(classes) ? classes : MACHINES_FLEET_CLASSES;
  var esc = machinesVmEscape();
  var action = machinesVmIsRecord(f.action) ? f.action : null;
  var link = machinesVmIsRecord(f.link) ? f.link : null;
  function line(text, attr) {
    return text ? '<p class="' + esc(c.explain) + '"' + (attr || '') + '>' + esc(text) + '</p>' : '';
  }
  var html = '<div class="' + esc(c.bar) + '" data-fleet-state="' + esc(f.state) + '" data-tone="' + esc(f.tone || 'muted') + '">'
    + '<p class="' + esc(c.sentence) + '">' + esc(f.sentence) + '</p>';
  if (f.explain) html += '<p class="' + esc(c.explain) + '">' + esc(f.explain) + '</p>';
  // step line, counts, chip, eta, safety line — and: every status that
  // also applies, each with its own control, so ONE bar still tells both stories.
  html += line(f.line, ' data-fleet-switch-steps');
  html += line(f.counts, ' data-fleet-switch-counts');
  html += f.chip ? line(f.chip.text, ' data-fleet-chip="' + esc(f.chip.tone) + '"') : '';
  html += line(f.eta);
  html += line(f.safety);
  (Array.isArray(f.also) ? f.also : []).forEach(function (other) {
    html += '<p class="' + esc(c.sentence) + '" data-fleet-also="' + esc(other.state) + '">' + esc(other.sentence) + '</p>';
    if (other.action) {
      html += '<button type="button" class="' + esc(c.action) + '" data-fleet-action="' + esc(other.action.id) + '"'
        + (other.action.machineId ? ' data-machine-id="' + esc(other.action.machineId) + '"' : '') + '>' + esc(other.action.label) + '</button>';
    }
  });
  if (link) {
    // The bar's own zero-margin line class (no CSS is added for a new state): the anchor takes its
    // colour from `.mpc-fleet-link`, which BOTH sheets already style.
    html += '<p class="' + esc(c.explain) + '">'
      + '<a class="' + esc(c.link) + '" href="' + esc(link.href) + '" target="_blank" rel="noopener">' + esc(link.label) + '</a>'
      + '</p>';
  }
  if (action) {
    html += '<button type="button" class="' + esc(c.action) + '" data-fleet-action="' + esc(action.id) + '"'
      + (action.machineId ? ' data-machine-id="' + esc(action.machineId) + '"' : '') + '>' + esc(action.label) + '</button>';
  }
  return html + machinesSwitchCall('machinesFleetDismissHtml', { fleet: f, classes: c }, '') + '</div>'; // the ONE × that rides the same delegated dispatcher
}

// Adopt-legacy MINTS the pool itself, then trust is set on THIS machine, then the page
// reloads. The pages execute these through their own request helper, which owns auth.
var MACHINES_VM_FLEET_MAKE_POOL_STEPS = Object.freeze([
  Object.freeze({ method: 'POST', path: '/api/pool/adopt-legacy', body: Object.freeze({}) }),
]);
var MACHINES_VM_FLEET_TRUST_STEPS = Object.freeze([
  Object.freeze({ method: 'PUT', path: '/api/hub-bridge/trust', body: Object.freeze({ default: 'pool' }) }),
]);

/**
 * one plain sentence per machine the automatic main machine could not be forwarded to.
 * A member without an owner channel is finished on its own page, so the sentence names the machine
 * (the link itself is work) and never the raw code.
 */
function machinesVmFleetFinishToasts(result, facts) {
  var forwarded = Array.isArray(result && result.forwarded) ? result.forwarded : [];
  return forwarded.filter(function (row) {
    return machinesVmIsRecord(row) && row.ok === false;
  }).map(function (row) {
    return 'Finish on ' + machinesVmNameForId(row.targetInstanceId, facts) + ' — open its CTM page';
  });
}

/** every `{adopted:false}` row becomes ONE plain sentence, its name resolved from the facts. */
function machinesVmFleetJoinToasts(payload, facts) {
  var rows = Array.isArray(payload && payload.results) ? payload.results : [];
  return rows.filter(function (r) { return machinesVmIsRecord(r) && r.adopted === false; }).map(function (r) {
    return "Couldn't add " + machinesVmNameForId(r.id, facts) + ' to the pool — ' + machinesErrorText(r.code);
  });
}

/**
 * The code behind a failed request: a server code when there is one, else a plain fallback topic.
 * Desktop's helper returns `{ok:false}` bodies and the phone's REJECTS with the parsed body on
 * `.payload`, so both shapes are read here (the pages never have to adapt it).
 */
function machinesVmFleetErrorCode(error) {
  var e = machinesVmIsRecord(error) ? error : {};
  var body = machinesVmIsRecord(e.payload) ? e.payload : {};
  return machinesVmText(e.code) || machinesVmText(body.code) || machinesVmText(body.error) || 'pool_adopt_failed';
}

/** The ONLY moment a fleet control is disabled: the button says what it is doing, then is restored. */
function machinesVmFleetBusy(node, label) {
  if (!node) return function () {};
  var was = machinesVmText(node.textContent);
  node.disabled = true;
  if (typeof node.setAttribute === 'function') node.setAttribute('aria-disabled', 'true');
  node.textContent = label;
  return function () {
    node.disabled = false;
    if (typeof node.removeAttribute === 'function') node.removeAttribute('aria-disabled');
    node.textContent = was;
  };
}

/**
 * the facts `machinesFleetStatus` reads, adapted from the page-state shape BOTH pages already
 * keep (`machines`, `pool`, `selfHub`, `selfInstanceId`, `selfSettings`, `self`) — no page has to
 * build this object by hand, and desktop/phone can never drift.
 */
function machinesFleetFacts(state, now) {
  var s = machinesVmIsRecord(state) ? state : {};
  var pendingCounts = machinesVmPendingFn('machinesVmPendingCounts'); // the moved trio
  return {
    now: machinesVmNum(now),
    pool: s.pool || null,
    rows: Array.isArray(s.machines) ? s.machines : [],
    selfHub: s.selfHub || null, uplinkSelf: s.uplinkSelf || null, // /api/machines's own uplink block, when the page kept it (selfHub.uplinkSelf is the same object)
    // the count comes from the raw rows both pages already hold — no page counts.
    pending: pendingCounts ? pendingCounts(s.accessPending) : {},
    // the BROWSER asks alone, which the card status line counts ("1 browser request waiting").
    pendingBrowser: machinesVmBrowserPendingCounts(s.accessPending),
    // the RAW pending rows grouped by machine — the card's "Waiting for you" region reads
    // its own group from here, so neither page has to thread them through its own markup.
    asks: machinesVmAsksByMachine(s.accessPending),
    self: { instanceId: s.selfInstanceId, settings: s.selfSettings, latest: s.self && s.self.latest },
    // the `/api/owner-presence` body the page read, passed through UNTOUCHED — the
    // sentence names the host only when this carries a non-stale `active` surface.
    ownerPresence: s.ownerPresence || null,
    // The `/api/pool/replicas`
    // rows the page read, passed through UNTOUCHED — the card's own Details section renders the box-DB
    // copy freshness from them. null / absent ⇒ every card renders exactly as before (no replica read).
    replicas: s.replicas || null,
    // The retained samples behind each card's glance — the member row's own
    // history, and This Mac's host-stats payload under its own id. The Power line judges "slept in
    // the last 24 h" against these, so the glance says what the old card's Power fact said.
    histories: machinesVmHistories(s),
  };
}

function machinesVmHistories(state) {
  var map = machinesVmIsRecord(state && state.histories) ? Object.assign({}, state.histories) : {};
  var selfId = machinesVmText(state && state.selfInstanceId);
  if (selfId && state && state.self) map[selfId] = state.self;
  return map;
}

/** The sample rows behind `id`'s glance (never throws; a bare realm reads none). */
function machinesVmHistoryRowsFor(facts, id) {
  var rows = machinesVmShared('machineHistoryRows');
  var map = machinesVmIsRecord(facts && facts.histories) ? facts.histories : {};
  var raw = map[machinesVmText(id)];
  return rows ? rows(raw) : (Array.isArray(raw) ? raw : []);
}

/**
 * `show-machine`: scroll a machine's card into view and highlight it for 2 s. The page injects
 * `caps.doc` (its own document) and `caps.timers` (its ONE timer seam), so the module still makes no
 * clock or timer call of its own.
 */
function machinesVmFleetHighlight(caps, machineId) {
  var c = machinesVmIsRecord(caps) ? caps : {};
  var doc = machinesVmIsRecord(c.doc) ? c.doc : null;
  var id = machinesVmText(machineId);
  var panel = doc && typeof doc.getElementById === 'function' ? doc.getElementById('machines-panel') : null;
  var scope = panel || doc;
  if (!id || !scope || typeof scope.querySelector !== 'function') return false;
  var card = scope.querySelector('[data-machine-id="' + id.replace(/["\\]/g, '') + '"]');
  if (!card) return false;
  if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'center' });
  var cls = machinesVmText((c.classes || MACHINES_FLEET_CLASSES).highlight) || 'mpc-fleet-highlight';
  if (card.classList) {
    card.classList.add(cls);
    if (c.timers && typeof c.timers.set === 'function') c.timers.set(function () { if (card.classList) card.classList.remove(cls); }, 2000);
  }
  return true;
}

/**
 * bind the surface's ONE delegated `data-fleet-action` listener on `container` and dispatch
 * every action through the shared `machinesFleetAction`. Idempotent (a re-render never double-binds)
 * and inert until the DOM is there — a render that happens before `machinesFleetMount` is loaded
 * simply has no bar to bind.
 * @returns {boolean} true when THIS call bound the listener
 */
function machinesFleetMount(container, caps) {
  if (!container || typeof container.addEventListener !== 'function') return false;
  if (container.dataset && container.dataset.machinesFleetBound === '1') return false;
  if (container.dataset) container.dataset.machinesFleetBound = '1';
  container.addEventListener('click', function (event) {
    var node = event && event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-fleet-action]') : null;
    if (!node) return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    return machinesFleetAction(caps, node.getAttribute('data-fleet-action'), node, node.getAttribute('data-machine-id') || '');
  });
  return true;
}

/**
 * 's fleet action, shared by both surfaces. `caps` is the page's own context — it renders and
 * fetches nothing ITSELF: `request(path, {method, body})` (the page's helper, which owns auth),
 * `reload()`, `openAdd()`, `openPairCode()`, `openConfig(node)`, `toast(text)`, `facts()`, plus the
 * `doc` / `timers` / `classes` a `show-machine` highlight needs. `node` is the clicked button (busy
 * state only), `machineId` its row.
 * @returns {Promise|boolean}
 */
function machinesFleetAction(caps, action, node, machineId) {
  var c = machinesVmIsRecord(caps) ? caps : {};
  function has(name) { return typeof c[name] === 'function'; }
  function run(steps) {
    return steps.reduce(function (chain, step) {
      return chain.then(function (out) {
        if (!has('request')) return out.concat([null]);
        return Promise.resolve(c.request(step.path, { method: step.method, body: step.body }))
          .then(function (payload) { return out.concat([payload]); });
      });
    }, Promise.resolve([]));
  }
  function fail(error, fallback) {
    if (has('toast')) c.toast(machinesErrorText(machinesVmFleetErrorCode(error), fallback));
    return false;
  }
  function reload() { return has('reload') ? c.reload() : true; }
  if (action === 'add') return has('openAdd') ? c.openAdd() : false;
  if (action === 'pair-again') return has('openPairCode') ? c.openPairCode() : false;
  if (action === 'show-machine') return machinesVmFleetHighlight(c, machineId);
  // the LAN-key alarm's ONE write is owned by the card script that renders the button
  // (public/js/machines-card-html.js `machinesCardLanRepin`), read at CALL time as that script's global
  // — a realm carrying only this file renders the alarm and the click is inert, never a throw.
  if (action === 'lan-repin') return typeof machinesCardLanRepin === 'function' ? machinesCardLanRepin(c, node, machineId) : false; if (action === 'dismiss-fleet') { machinesSwitchCall('machinesFleetDismiss', { caps: c, node: node }, null); return reload(); } // the bar's × writes the shared store, then the page repaints (the bar is gone)
  // "Show progress" OPENS the inline panel (steps + counts + reason +
  // since) in the target card, and closes it on the next click; no host ⇒ the original highlight.
  if (action === 'show-switch') {
    var facts8 = has('facts') ? c.facts() : null;
    var target8 = machinesSwitchCall('machinesSwitchView', facts8, null);
    var host8 = target8 && c.doc && typeof c.doc.querySelector === 'function'
      ? c.doc.querySelector('[data-machine-hub-role="' + machinesVmText(target8.targetId) + '"]') : null;
    if (host8 && typeof host8.insertAdjacentHTML === 'function') {
      var open8 = typeof host8.querySelector === 'function' ? host8.querySelector('[data-machine-hub-switch-panel]') : null;
      if (open8 && typeof open8.remove === 'function') open8.remove();
      else host8.insertAdjacentHTML('beforeend', machinesSwitchCall('machinesVmSwitchPanelHtml', facts8, ''));
      return true;
    }
    var sv = machinesSwitchCall('machinesSwitchHighlightTarget', facts8, '');
    return sv ? machinesVmFleetHighlight(c, sv) : false;
  }
  if (action === 'choose-main') return has('openConfig') ? c.openConfig(node) : false;
  // "Finish setup" runs the server's own automatic-main-machine step, then reloads.
  // `needs_choice` (two enabled hubs) falls back to the dialog the owner already knows.
  if (action === 'finish-setup') {
    var done = has('facts') ? c.facts() : {};
    return Promise.resolve(has('request') ? c.request('/api/population-assignment/auto', { method: 'POST', body: {} }) : null)
      .then(function (payload) {
        var result = (payload && payload.mainMachine) || {};
        if (result.state === 'needs_choice' || result.state === 'disabled') return has('openConfig') ? c.openConfig(node) : false;
        if (result.state === 'failed') return fail({ code: result.code }, "Couldn't finish setup");
        machinesVmFleetFinishToasts(result, done).forEach(function (text) { if (has('toast')) c.toast(text); });
        return reload();
      })
      .catch(function (error) { return fail(error, "Couldn't finish setup"); });
  }
  if (action === 'trust-pool') {
    return run(MACHINES_VM_FLEET_TRUST_STEPS).then(reload, function (error) { return fail(error, "Couldn't update pool trust"); });
  }
  if (action === 'make-pool') {
    var restore = machinesVmFleetBusy(node, 'Making a pool…');
    var facts = has('facts') ? c.facts() : {};
    return run(MACHINES_VM_FLEET_MAKE_POOL_STEPS)
      .then(function (out) {
        return run(MACHINES_VM_FLEET_TRUST_STEPS).then(function () {
          restore();
          machinesVmFleetJoinToasts(out[0], facts).forEach(function (text) { if (has('toast')) c.toast(text); });
          return reload();
        });
      })
      .catch(function (error) { restore(); return fail(error, "Couldn't make the pool"); });
  }
  return false;
}

// ── machinesViewModel ──────────────────────────────────────────────────────────────────────
function machinesVmGlanceFor(sample, history, now) {
  var pow = machinesVmShared('machinePowerText');
  var taskFn = machinesVmShared('machineTaskLine');
  sample = machinesVmIsRecord(sample) ? sample : null;
  return {
    cpu: machinesVmPctOrDash(sample ? sample.cpuPct : null),
    mem: machinesVmPctOrDash(machinesVmMemPct(sample)),
    // The presenter judges "did it sleep in the last 24 h" against the INJECTED clock — never 0.
    power: pow ? pow(sample, history || [], machinesVmNum(now)) : '',
    tasks: taskFn ? taskFn(sample && sample.tasks) : '',
  };
}

function machinesVmSectionsFor(pendingCount) {
  return MACHINES_SECTION_ORDER.map(function (key) {
    var waiting = key === 'access' && pendingCount > 0;
    return {
      key: key,
      title: MACHINES_VM_SECTION_TITLES[key],
      badge: waiting ? pendingCount + ' waiting' : '',
      open: waiting,
    };
  });
}

function machinesVmOverflowFor(row) {
  var hidden = machinesVmRowHidden(row);
  // "Upgrade connection" exists ONLY for a row this hub dials with the legacy one-way env
  // token — a pool-key or missing-credential row has nothing to upgrade.
  var upgrade = machinesVmText(row && row.peerCredential) === 'env'
    ? [{ id: 'upgrade', label: 'Upgrade connection', danger: false }] : [];
  return [
    { id: hidden ? 'show' : 'hide', label: hidden ? 'Show in picker' : 'Hide from picker', danger: false },
  ].concat(upgrade, [
    { id: 'remove', label: 'Remove', danger: true },
  ]);
}

function machinesVmRowCard(row, facts) {
  var sample = row && row.stats && machinesVmIsRecord(row.stats.sample) ? row.stats.sample : null;
  var now = machinesVmNum(facts && facts.now);
  return {
    id: machinesVmText(row && row.instanceId),
    self: false,
    name: machinesVmRowName(row, ''),
    health: machinesVmText(row && row.health || 'unknown'),
    // the ONE role sentence, and the chip's short form of it. The row rides along so the
    // sentence can tell an un-probed row ("not read yet") from a box that published no usable role.
    role: machinesVmRoleSentence(row && row.instanceId, row && row.hub, facts, now, row),
    chip: machinesRoleChip(row && row.hub, { now: now, instanceId: row && row.instanceId, facts: facts, row: row }),
    status: machinesCardStatus(row, facts),
    glance: machinesVmGlanceFor(sample, machinesVmHistoryRowsFor(facts, machinesVmText(row && row.instanceId)), now),
    sections: machinesVmSectionsFor(machinesVmPendingFor(row, facts)),
    // this machine's own pending asks — the card's "Waiting for you" region reads them.
    asks: machinesVmAsksFor(facts, row && row.instanceId),
    // the three LAN-key fields the served row carries while a pinned dial has met a
    // DIFFERENT leaf (`lib/machine-lan-repin.js` — in-memory, never stored). Passed through RAW: the
    // alarm is decided and rendered by the card that shows it (public/js/machines-card-html.js
    // `machinesCardLanKeyHtml`), so no second copy of "which states are an alarm" can drift.
    lanKey: row ? { state: machinesVmText(row.lanKeyState), spki: machinesVmText(row.presentedSpki), code: machinesVmText(row.lanKeyProof) } : null,
    // a stale machine's own quiet note (its PT last-seen, or "never connected")
    // with the EXISTING Remove action. Null on a card seen in the last 24 h, so live cards are unchanged.
    staleNote: machinesVmStaleNote(row, facts),
    overflow: machinesVmOverflowFor(row),
  };
}

function machinesVmSelfCard(facts) {
  var self = machinesVmIsRecord(facts && facts.self) ? facts.self : null;
  var latest = self && machinesVmIsRecord(self.latest) ? self.latest : null;
  var now = machinesVmNum(facts && facts.now);
  var selfId = machinesVmSelfId(facts);
  var selfHub = machinesVmSelfHub(facts);
  var chip = machinesRoleChip(selfHub && selfHub.hub, { now: now, instanceId: selfId, facts: facts });
  // "none on the self card when there are no rows" — a lone "Box" chip is noise.
  if (chip && chip.text === 'Box' && machinesVmRows(facts).length === 0) chip = null;
  var seen = '';
  if (latest && latest.at) seen = machinesVmAgo(latest.at, now);
  var hidden = !!(machinesVmIsRecord(self && self.settings) && self.settings.hidden);
  return {
    id: selfId,
    self: true,
    name: machinesVmSelfName(facts) || 'This computer',
    health: 'reachable',
    // the role sentence is never dropped — it is the card's ONE statement of what this
    // machine is for, even when the lone-machine chip would be noise.
    role: machinesVmRoleSentence(selfId, selfHub && selfHub.hub, facts, now),
    chip: chip,
    status: {
      text: seen && seen !== 'never seen' ? 'Online · seen ' + seen : 'Online · seen just now',
      tone: 'ok',
      section: '',
    },
    glance: machinesVmGlanceFor(latest, machinesVmHistoryRowsFor(facts, machinesVmSelfId(facts)), now),
    sections: machinesVmSectionsFor(machinesVmPendingCount(facts, machinesVmSelfId(facts))),
    // this machine's own pending asks lead its own card, in the region above Details.
    asks: machinesVmAsksFor(facts, selfId),
    // The self card's own overflow — picker visibility and nothing
    // else. It has no Remove (there is no row to forget) and no Upgrade (it dials nothing).
    overflow: [{ id: hidden ? 'show' : 'hide', label: hidden ? 'Show in picker' : 'Hide from picker', danger: false }],
  };
}

function machinesVmSettings(facts) {
  var pool = machinesVmFactsPool(facts);
  var hasPool = machinesVmHasPool(pool);
  var rows = machinesVmRows(facts);
  var selfId = machinesVmSelfId(facts);
  var selfName = machinesVmSelfName(facts) || 'This computer';
  var coordinators = machinesSwitchCall('machinesVmCoordinatorIds', facts, []);
  var choices = [{ id: selfId, name: selfName }].concat(rows.map(function (row) {
    return { id: machinesVmText(row && row.instanceId), name: machinesVmRowName(row, '') };
  }));
  var mainName = machinesSwitchCall('machinesVmMainMachineName', facts, '');
  var backupName = coordinators.length > 1 ? machinesVmNameForId(coordinators[1], facts) : '';
  var applicationBytes = null;
  var selfHub = machinesVmSelfHub(facts);
  if (selfHub && machinesVmIsRecord(selfHub.traffic) && Number.isSafeInteger(selfHub.traffic.applicationBytes)) {
    applicationBytes = selfHub.traffic.applicationBytes;
  }
  var bytesText = applicationBytes === null ? 'unknown' : machinesVmBytes(applicationBytes);
  var queueLength = null;
  if (selfHub && machinesVmIsRecord(selfHub.bulk) && Number.isSafeInteger(selfHub.bulk.queueLength)) {
    queueLength = selfHub.bulk.queueLength;
  }
  return {
    mainMachine: {
      current: mainName,
      choices: choices,
      editable: hasPool,
      backup: backupName,
    },
    trafficText: 'CTM data exchanged with other machines since CTM started: ' + bytesText + ' (approximate)',
    queueText: backupName
      ? 'Waiting to copy to the backup machine: ' + (queueLength === null ? 'unknown' : String(queueLength))
      : '',
  };
}

/**
 * @param {object} facts
 * @param {object|null} facts.pool GET /api/pool/status body ({hasPool, poolId, members, problems, trust, secret})
 * @param {object[]} facts.rows GET /api/machines data.machines
 * @param {object|null} facts.selfHub GET /api/machines data.selfHub
 * @param {object|null} facts.self { instanceId, settings, latest, history, accessStatus }
 * @param {object} facts.pending { [machineId]: number } pending hub-bridge asks
 * @param {number} facts.now ms epoch (injected; never read from a clock inside)
 * @returns {object} the MachinesView
 */
function machinesViewModel(facts) {
  var f = machinesVmIsRecord(facts) ? facts : {};
  var cards = [machinesVmSelfCard(f)].concat(machinesVmRows(f).map(function (row) { return machinesVmRowCard(row, f); }));
  // the box-DB copy join is the replicas half's own (public/js/machines-replicas-view.js)
  // this is the ONE hook — it threads each card its own rows, or nothing when that script is absent.
  machinesSwitchCall('machinesVmAttachReplicas', { facts: f, cards: cards }, null);
  return { fleet: machinesFleetStatus(f), cards: cards, settings: machinesVmSettings(f) };
}

// ── the viewer's open/closed section store ──────────────────────────────────────────
// ONE key and ONE shape for both pages: `<machineId>:<section>` → bool, plus Fleet settings' own
// `fleet:settings`. The desktop page kept its own copy (public/js/app/machines-page.js); this is the
// canonical one, so a card that a phone opened and a card the desktop opened agree — and so holds
// (the phone page grows by an alias, never by a second implementation).
var MACHINES_SECTIONS_KEY = 'ctm.machines.sections';

function machinesSectionsStorage() {
  var g = machinesVmGlobal();
  try {
    return g && g.localStorage ? g.localStorage : null;
  } catch (error) {
    return null; // expected: the viewer's own storage policy blocks the read — sections start closed
  }
}

/** The viewer's own map. Never throws: no storage, or a half-written value, reads as empty. */
function machinesSectionsRead() {
  try {
    var store = machinesSectionsStorage();
    var raw = store ? store.getItem(MACHINES_SECTIONS_KEY) : null;
    var parsed = raw ? JSON.parse(raw) : null;
    if (machinesVmIsRecord(parsed)) return parsed;
  } catch (error) { /* expected: no storage at all, or a value another tab left half-written */ }
  return {};
}

function machinesSectionsWrite(store) {
  var target = machinesSectionsStorage();
  if (!target) return false;
  try {
    target.setItem(MACHINES_SECTIONS_KEY, JSON.stringify(machinesVmIsRecord(store) ? store : {}));
    return true;
  } catch (error) {
    return false; // expected: storage unavailable or over quota — the render has already happened
  }
}

/** Fold the scope's `<details open>` state into the store before the re-render replaces the markup. */
function machinesSectionsCapture(scope) {
  var store = machinesSectionsRead();
  var nodes = scope && typeof scope.querySelectorAll === 'function' ? scope.querySelectorAll('details[data-section]') : [];
  var changed = false;
  for (var i = 0; i < nodes.length; i += 1) {
    var node = nodes[i];
    var card = node && typeof node.closest === 'function' ? node.closest('[data-machine-id]') : null;
    var machineId = card && typeof card.getAttribute === 'function' ? machinesVmText(card.getAttribute('data-machine-id')) : '';
    var section = node && typeof node.getAttribute === 'function' ? machinesVmText(node.getAttribute('data-section')) : '';
    if (!machineId || !section) continue;
    var open = node.open === true || (typeof node.hasAttribute === 'function' && node.hasAttribute('open'));
    if (store[machineId + ':' + section] !== open) { store[machineId + ':' + section] = open; changed = true; } /* machine-id-ok: a per-section fold store key, never owner-facing text */
  }
  if (changed) machinesSectionsWrite(store);
  return store;
}

// The surface, as ONE object: a browser global for the two classic-script pages, and the
// module's exports under Node.
var MACHINES_VIEW_MODEL = {
  machinesViewModel: machinesViewModel,
  machinesFleetStatus: machinesFleetStatus,
  machinesFleetBarHtml: machinesFleetBarHtml,
  machinesFleetAction: machinesFleetAction,
  machinesFleetMount: machinesFleetMount,
  machinesFleetFacts: machinesFleetFacts,
  // /: the trio lives in js/machine-access-shared.js, loaded AFTER this file, so every key is a thin wrapper resolving at CALL time — `{}` for counts, `undefined` for the rest.
  machinesVmPendingCounts: function () { var f = machinesVmPendingFn('machinesVmPendingCounts'); return f ? f.apply(null, arguments) : {}; },
  machinesPendingSignature: function () { var f = machinesVmPendingFn('machinesPendingSignature'); return f ? f.apply(null, arguments) : undefined; },
  machinesPaintPending: function () { var f = machinesVmPendingFn('machinesPaintPending'); return f ? f.apply(null, arguments) : undefined; },
  machinesCardStatus: machinesCardStatus,
  machinesRoleChip: machinesRoleChip,
  machinesErrorText: machinesErrorText,
  // the ONE fresh-outage predicate — a card/badge can ask it without the bar.
  machinesVmIsStale: machinesVmIsStale,
  // the card shell and its section bodies
  // moved VERBATIM to public/js/machines-card-html.js, which every loader runs right after this file.
  // What stays here is the 8 downward helpers those builders call — the extracted file binds them
  // through its own guarded Node require, and in the browser they are already globals from this script.
  machinesVmEscape: machinesVmEscape,
  machinesVmShared: machinesVmShared,
  machinesVmSharedValue: machinesVmSharedValue,
  machinesVmText: machinesVmText,
  machinesVmNum: machinesVmNum,
  machinesVmIsRecord: machinesVmIsRecord,
  machinesVmBytes: machinesVmBytes,
  MACHINES_VM_SECTION_TITLES: MACHINES_VM_SECTION_TITLES,
  // the ONE section store both pages read, write and capture through.
  machinesSectionsRead: machinesSectionsRead,
  machinesSectionsWrite: machinesSectionsWrite,
  machinesSectionsCapture: machinesSectionsCapture,
  MACHINES_SECTIONS_KEY: MACHINES_SECTIONS_KEY,
  MACHINES_SECTION_ORDER: MACHINES_SECTION_ORDER,
  MACHINES_FLEET_CLASSES: MACHINES_FLEET_CLASSES,
  MACHINES_FLEET_CLASSES_PHONE: MACHINES_FLEET_CLASSES_PHONE,
  FLEET_STATES: FLEET_STATES,
  // the switch script binds these four downward helpers through this module; its own names merge in below.
  machinesVmGlobal: machinesVmGlobal, machinesVmNameForId: machinesVmNameForId, machinesVmRowName: machinesVmRowName,
  machinesVmHubPresenter: machinesVmHubPresenter, machinesVmSelfHub: machinesVmSelfHub,
};

if (typeof module === 'object' && module.exports) module.exports = MACHINES_VIEW_MODEL;
// the coordinator-switch half moved VERBATIM to public/js/machines-switch-view.js
// loaded right after this file by both pages: its surface is merged back into this module, and the moved
// names this file still calls are read back AT CALL TIME (module under Node, that script's global in a
// page), so a realm carrying only this file reads "no switch runs" — the pending trio's own guard.
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { Object.assign(module.exports, require('./machines-switch-view.js')); } catch (e) { /* expected: a harness without the switch half — its names degrade away */ }
  try { Object.assign(module.exports, require('./machines-replicas-view.js')); } catch (e) { /* expected: a harness without the replicas half — its names degrade away */ }
}
function machinesSwitchCall(name, arg, fallback) {
  var f = typeof MACHINES_VIEW_MODEL[name] === 'function' ? MACHINES_VIEW_MODEL[name] : (machinesVmRoot && typeof machinesVmRoot[name] === 'function' ? machinesVmRoot[name] : machinesCardScriptFn(name));
  var out = f ? f(arg) : null;
  return out == null ? fallback : out; // no module, no page global ⇒ the switch feature is absent here
}
// a fleet-truth name that lives in public/js/machines-card-html.js — this file is AT the 1,500-line cap (tools/file-size-lint.js rule b) and its surface is a pinned contract, so those helpers live in the card-builders script, which both pages already load right after this one. Resolved LAZILY, per call (module under Node; a classic-script page is served by `machinesVmRoot` above), so a Node realm that required the card builders while this file was still loading gets the finished surface on the next call rather than a stale empty one.
function machinesCardScriptFn(name) { if (typeof require !== 'function' || typeof module !== 'object' || !module.exports) return null; try { var m = require('./machines-card-html.js'); return m && typeof m[name] === 'function' ? m[name] : null; } catch (e) { return null; /* expected: a harness without the card builders — the caller's own fallback stands */ } }
