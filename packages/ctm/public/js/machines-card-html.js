// public/js/machines-card-html.js — the card HTML builders, split out of
// public/js/machines-view-model.js. Same house pattern: a flat classic script, no UMD wrapper.
//
// Moved VERBATIM from the view model: MACHINES_CARD_ELS, the two per-surface class maps,
// MACHINES_CARD_ACTS, every machinesCard*Html builder, machinesSignInRowHtml and machinesCardShellHtml.
// public/index.html, public/m/index.html and public/m/sw.js's cached shell all load this file
// IMMEDIATELY AFTER machines-view-model.js, so in the browser the downward helpers below are already
// globals from the earlier script and this file only ADDS MACHINES_CARD_HTML.
//
// It renders no HTML INTO the page and fetches NOTHING, exactly like the view model: every fact it
// needs is CALLED through the shipped machine-pool-shared.js presenters, reached through
// machinesVmShared / machinesVmSharedValue.

// Node only: LITERAL relative require (the public runtime closure guard refuses a nonliteral loader).
var machinesCardVm = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  machinesCardVm = require('./machines-view-model.js');
  var machinesVmEscape = machinesCardVm.machinesVmEscape;
  var machinesVmShared = machinesCardVm.machinesVmShared;
  var machinesVmSharedValue = machinesCardVm.machinesVmSharedValue;
  var machinesVmText = machinesCardVm.machinesVmText;
  var machinesVmNum = machinesCardVm.machinesVmNum;
  var machinesVmIsRecord = machinesCardVm.machinesVmIsRecord;
  var machinesVmBytes = machinesCardVm.machinesVmBytes;
  var machinesVmRowName = machinesCardVm.machinesVmRowName; // the ONE label ladder, never an id
  // the re-pin action's own refusal line (a visible string never carries a raw code).
  var machinesErrorText = machinesCardVm.machinesErrorText;
  // the box-DB copy lines print a Pacific time (formatter from the view model).
  var machinesVmPacificTime = machinesCardVm.machinesVmPacificTime;
  var MACHINES_VM_SECTION_TITLES = machinesCardVm.MACHINES_VM_SECTION_TITLES;
}

// (3): the module
// that renders the card's Mac-permission group — DESKTOP-ONLY (public/index.html loads it; the phone shell
// does not), so a phone realm renders no group. It, not this file, carries the group title: this file is
// phone-loaded and the phone's copy scan pins every "Mac" literal in one
// (tests/phone-box-filter.test.js). Node only: LITERAL relative require, house pattern.
var machinesCardPermission = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machinesCardPermission = require('./core/owner-asks-permission-card.js'); } catch (e) { machinesCardPermission = null; /* expected: a harness without the permission module renders no group */ }
}

// the repository's ONE dismiss store, public/js/core/notice-dismiss.js — a UMD module
// both pages load before any banner code. Required here for the Node realm; in a browser the UMD set
// `window.CtmNoticeDismiss` and this stays null. Guarded: a realm without it simply never dismisses
// (the bar always shows, and it renders no dead × — see machinesFleetDismissHtml), never throws.
var machinesCardDismiss = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machinesCardDismiss = require('./core/notice-dismiss.js'); } catch (e) { machinesCardDismiss = null; /* expected: a harness without the shared store — warnings never hide */ }
}

// ── the card shell — rows 1–3, the section wrappers and the three section bodies ───────
// Pure string builders: no DOM, no clock. The element ids ride on the elements — the A series for
// This Mac, the B series for a member row. Section BODIES call the page's own presenters through
// machinesVmShared (guarded, so a bare realm renders less rather than throwing), and every action is
// an inline call to a page global, exactly as the old card wired them.
//
// the SAME builders render BOTH surfaces. The only per-surface inputs are the class
// map (MACHINES_CARD_CLASSES / MACHINES_CARD_CLASSES_PHONE, the fleet-bar pattern above at :633) and
// the action-attribute map (MACHINES_CARD_ACTS: the desktop's inline `onclick=` vs the phone's
// delegated `data-*` hooks). Both default to the desktop, so machines-page.js output cannot move.
var MACHINES_CARD_ELS = Object.freeze({
  self: Object.freeze({ card: 'A1', dot: 'A2', name: 'A3', facts: 'A10', cpu: 'A8', mem: 'A9', new: 'A13', fav: 'A12', overflow: Object.freeze({ hide: 'A14', show: 'A14' }) }),
  member: Object.freeze({ card: 'B1', dot: 'B2', name: 'B3', facts: 'B13', cpu: 'B11', mem: 'B12', new: 'B18', fav: 'B17', overflow: Object.freeze({ hide: 'B19', show: 'B19', upgrade: 'B20', remove: 'B21' }) }),
});

// The card's class map. Every token the shared builders emit is here, so a surface swaps the
// WHOLE look by passing one object and no builder ever hard-codes a surface class.
var MACHINES_CARD_CLASSES = Object.freeze({
  card: 'machine-page-card', self: 'machine-page-self',
  row: 'mpc-card-row mpc-head', dot: 'mpc-dot', name: 'mpc-name', nameId: 'mpc-name-id', chip: 'mpc-chip', status: 'mpc-status', role: 'mpc-role',
  glance: 'mpc-glance', spark: 'mpc-spark', sparkLabel: 'mpc-spark-label', sparkVal: 'mpc-spark-val', glanceFact: 'mpc-glance-fact',
  section: 'mpc-section', sectionHead: 'mpc-section-head', sectionTitle: 'mpc-section-title', badge: 'mpc-badge', sectionBody: 'mpc-section-body',
  overflow: 'mpc-overflow', overflowBtn: 'mpc-btn mpc-overflow-btn',
  actions: 'mpc-actions', btn: 'mpc-btn', primary: 'mpc-btn mpc-primary', fav: 'mpc-btn mpc-fav', danger: 'mpc-danger',
  facts: 'mpc-facts',
  note: 'mpc-note', awayNote: 'mpc-note mpc-away-note', credLine: 'mpc-note mpc-cred-line',
  // the LAN-key identity alarm — the warning colour of `away-note` plus its own hook.
  lanWarn: 'mpc-note mpc-away-note mpc-lan-warn',
  fleet: 'mpc-fleet', stale: 'mpc-note mpc-stale', os: 'mpc-note mpc-os', technical: 'mpc-technical',
  outbound: 'mpc-outbound', hubHost: 'machine-hub-host',
  signinRow: 'mpc-btn mpc-signin-row', signinHint: 'mpc-signin-hint',
  // the "Waiting for you" region — the pending browser asks, directly under the card
  // header and above Details (the Access section keeps trust, grants and the log).
  asks: 'mpc-asks',
  // The fact row: the desktop's own `machinesStatBlock` markup is `<dt>`/`<dd>`.
  fact: 'mpc-fact', factLabelEl: 'dt', factLabel: '', factValueEl: 'dd', factValue: '',
  // the Access section's Connection/Permissions groups — the group title, the group
  // wrapper and the `<dl>` grid (machine-access.css dresses all three; app.css is not touched).
  accessFacts: 'mpc-facts mpc-access-facts', accessGroup: 'mpc-access-group', accessGroupTitle: 'mpc-access-group-title',
  // Which SHELL the surface renders into, for the presenters that build a link to the Access page:
  // the desktop's own document keeps the bare hash, `/m/` must name `index.html`.
  netScope: '',
});
var MACHINES_CARD_CLASSES_PHONE = Object.freeze({
  card: 'mp-card', self: 'mp-self',
  row: 'mp-card-row mp-head', dot: 'mp-dot', name: 'mp-name', nameId: 'mp-name-id', chip: 'mp-chip', status: 'mp-status', role: 'mp-role',
  glance: 'mp-glance', spark: 'mp-spark', sparkLabel: 'mp-spark-label', sparkVal: 'mp-spark-val', glanceFact: 'mp-glance-fact',
  section: 'mp-section', sectionHead: 'mp-section-head', sectionTitle: 'mp-section-title', badge: 'mp-badge', sectionBody: 'mp-section-body',
  overflow: 'mp-overflow', overflowBtn: 'mp-btn mp-overflow-btn',
  actions: 'mp-actions', btn: 'mp-btn', primary: 'mp-btn mp-primary', fav: 'mp-btn mp-fav', danger: 'mp-danger',
  facts: 'mp-facts',
  note: 'mp-note', awayNote: 'mp-note mp-away-note', credLine: 'mp-note mp-cred-line',
  // the phone's own LAN-key identity alarm hook (public/m/app.css dresses `.mp-lan-warn`).
  lanWarn: 'mp-note mp-away-note mp-lan-warn',
  fleet: 'mp-fleet', stale: 'mp-note mp-stale', os: 'mp-note mp-os', technical: 'mp-technical',
  outbound: 'mp-outbound', hubHost: 'machine-hub-host',
  signinRow: 'mp-btn mp-signin-row', signinHint: 'mp-signin-hint',
  // the phone's own "Waiting for you" region (public/m/app.css dresses `.mp-asks`).
  asks: 'mp-asks',
  // The phone's own fact row (markup its stylesheet and specs already read): label/value spans.
  fact: 'mp-fact', factLabelEl: 'span', factLabel: 'mp-fact-label', factValueEl: 'span', factValue: 'mp-fact-value',
  // the phone's own Connection/Permissions group tokens (public/css/machine-access.css).
  accessFacts: 'mp-facts mp-access-facts', accessGroup: 'mp-access-group', accessGroupTitle: 'mp-access-group-title',
  netScope: 'phone',
});


var machinesVmEscJson = function (value) { return machinesVmEscape()(JSON.stringify(value)); };

// The action-attribute map: the desktop calls its page globals inline; the phone emits the
// `data-*` hooks its ONE delegated listener already reads. Both return a full attribute (leading
// space), so the builders concatenate them without knowing which surface they are on.
var MACHINES_CARD_ACTS = Object.freeze({
  desktop: Object.freeze({
    // the change/blur path still calls the page's own machinesPageRename, which asks
    // the ONE seam (machinesNameEditDecision) before it writes — a box the repaint REMOVED, or one the
    // panel switch hid, is refused there (the desktop's own panel write sits inside the paint window, so
    // that surface needs no deferred settle). Enter commits through the seam's keydown.
    rename: function (spec) { return ' onchange="machinesPageRename(' + machinesVmEscJson(spec.machineId) + ', this.value, this)" onkeydown="machinesNameEditKeydown(event, this)"'; },
    newSession: function (spec) { return ' onclick="machinesPageNewSessionHere(' + machinesVmEscJson(spec.machineId) + ')"'; },
    favorite: function (spec) { return ' onclick="machinesPageToggle(' + machinesVmEscJson(spec.machineId) + ',\'favorite\')"'; },
    hidden: function (spec) { return ' onclick="machinesPageToggle(' + machinesVmEscJson(spec.machineId) + ',\'hidden\')"'; },
    remove: function (spec) { return ' onclick="machinesPageConfirmRemove(' + machinesVmEscJson(spec.machineId) + ')"'; },
    // the owner's "Re-verify" — re-runs the member-key proof for a changed LAN key. It
    // rides `data-fleet-action`, the ONE delegated panel dispatcher BOTH surfaces already bind
    // (machinesFleetMount / the phone's own listener), so neither page file gains a line for it.
    lanRepin: function () { return ' data-fleet-action="lan-repin"'; },
    upgrade: function (spec) { return ' onclick="machinesPageUpgradeConnection(' + machinesVmEscJson(spec.machineId) + ',' + machinesVmEscJson(spec.upgradeUrl || '') + ')"'; },
    signInToo: function (spec) { return ' onclick="machinesPageSignInToo(' + machinesVmEscJson(spec.origin) + ')"'; },
  }),
  phone: Object.freeze({
    rename: function (spec) { return ' data-machine-rename="' + machinesVmEscape()(spec.machineId) + '"'; },
    newSession: function (spec) { return ' data-machine-new-session="' + machinesVmEscape()(spec.machineId) + '"'; },
    favorite: function (spec) { return ' data-machine-toggle="' + machinesVmEscape()(spec.machineId) + '" data-machine-field="favorite"'; },
    hidden: function (spec) { return ' data-machine-toggle="' + machinesVmEscape()(spec.machineId) + '" data-machine-field="hidden"'; },
    remove: function (spec) { return ' data-machine-remove="' + machinesVmEscape()(spec.machineId) + '"'; },
    // the phone's "Re-verify" is the SAME delegated hook (the phone has no inline handlers).
    lanRepin: function () { return ' data-fleet-action="lan-repin"'; },
    upgrade: function (spec) {
      var id = machinesVmEscape()(spec.machineId);
      return ' data-machine-join="' + id + '" data-machine-url="' + machinesVmEscape()(spec.upgradeUrl || '') + '" data-machine-expected="' + id + '"';
    },
    signInToo: function (spec) { return ' data-machine-signin="' + machinesVmEscape()(spec.origin) + '"'; },
  }),
});

function machinesCardEls(self) { return self ? MACHINES_CARD_ELS.self : MACHINES_CARD_ELS.member; }

/** The surface's class map, or the desktop's (so a caller that passes nothing is unchanged). */
function machinesCardClasses(classes) { return machinesVmIsRecord(classes) ? classes : MACHINES_CARD_CLASSES; }
function machinesCardActMap(acts) { return machinesVmIsRecord(acts) ? acts : MACHINES_CARD_ACTS.desktop; }
function machinesCardAct(acts, name, spec) {
  var map = machinesCardActMap(acts);
  return typeof map[name] === 'function' ? map[name](spec) : MACHINES_CARD_ACTS.desktop[name](spec);
}

/** The view model's section for `key`, or the plain default (a card with no view still renders). */
function machinesCardSection(card, key) {
  var sections = (card && Array.isArray(card.sections)) ? card.sections : [];
  for (var i = 0; i < sections.length; i += 1) if (sections[i] && sections[i].key === key) return sections[i];
  return { key: key, title: MACHINES_VM_SECTION_TITLES[key] || key, badge: '', open: false };
}

/** One collapsed section. `open` is the view model's (a pending ask forces Access) or the viewer's. */
function machinesCardSectionHtml(machineId, card, key, store, inner, classes) {
  if (!inner) return '';
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var section = machinesCardSection(card, key);
  var open = section.open === true || store[String(machineId) + ':' + key] === true;
  return '<details class="' + esc(c.section) + '" data-section="' + esc(key) + '"' + (open ? ' open' : '') + '>'
    + '<summary class="' + esc(c.sectionHead) + '"><span class="' + esc(c.sectionTitle) + '">' + esc(section.title) + '</span>'
    + (section.badge ? '<span class="' + esc(c.badge) + '">' + esc(section.badge) + '</span>' : '')
    + '</summary><div class="' + esc(c.sectionBody) + '">' + inner + '</div></details>';
}

/**
 * the ONE word the card head may show beside the plain name — the server's
 * own duplicate qualifier ("(old)" / "(old 2)" / "(2)"), read off `label` minus `baseLabel`. An
 * explicit `nameQualifier` still wins; a legacy `Name (ctm-…)` suffix is an id in owner text and is
 * dropped here (the id belongs in the Details fold, never beside the box's name).
 */
function machinesCardNameQualifier(spec) {
  var s = spec || {};
  var base = machinesVmText(s.baseLabel).trim();
  var label = machinesVmText(s.label).trim();
  var suffix = base && label.indexOf(base) === 0 ? label.slice(base.length).trim() : '';
  return machinesVmText(s.nameQualifier) || (/^\((?:old(?: \d+)?|\d+)\)$/.test(suffix) ? suffix : '');
}

/**
 * Row 1: health dot · name (rename kept) · role chip · the ONE status line — and
 * the card's ONE ROLE SENTENCE right under it, always visible, for both surfaces. The
 * chip keeps the sentence's own short word ("Coordinator" / "Backup" / "Access hub" / "Box").
 */
function machinesCardHeadHtml(card, spec, el, classes, acts) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var qualifier = machinesCardNameQualifier(spec);
  var chip = card && card.chip && card.chip.text
    ? '<span class="' + esc(c.chip) + '" data-chip-tone="' + esc(card.chip.tone || 'muted') + '">' + esc(card.chip.text) + '</span>' : '';
  var status = (card && card.status) || {};
  var role = card ? machinesVmText(card.role) : '';
  return '<div class="' + esc(c.row) + '">'
    + '<span class="' + esc(c.dot) + '" data-health="' + esc(spec.health) + '" title="' + esc(spec.health) + '" data-el="' + el.dot + '"></span>'
    + '<input class="' + esc(c.name) + '" type="text" maxlength="80" spellcheck="false" value="' + esc(spec.name) + '"'
    + ' title="' + esc(spec.name) + '" aria-label="' + esc(spec.ariaLabel) + '" data-el="' + el.name + '"'
    // the box opens with the PLAIN name and carries that seed; the qualifier
    // ("(old)" / "(2)") rides a separate non-editable span, never inside the editable value.
    // the span no longer carries the instance id — an id is never owner text.
    + ' data-name-seed="' + esc(spec.name) + '" data-machine-id="' + esc(spec.machineId) + '"'
    + machinesCardAct(acts, 'rename', spec) + '>'
    + (qualifier ? '<span class="' + esc(c.nameId) + '">' + esc(qualifier) + '</span>' : '')
    + (spec.badge || '') + chip
    + '<span class="' + esc(c.status) + '" data-tone="' + esc(status.tone || 'muted') + '"'
    + (status.section ? ' data-status-section="' + esc(status.section) + '"' : '') + '>' + esc(status.text || '') + '</span>'
    + '</div>'
    + (role ? '<p class="' + esc(c.role) + '">' + esc(role) + '</p>' : '');
}

/** Row 2: CPU · MEM (mini sparkline + %) · Power · Tasks. */
function machinesCardGlanceHtml(card, spec, el, classes) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var sparkline = machinesVmShared('machineHistorySparkline');
  var glance = (card && card.glance) || {};
  function spark(label, values, value, id) {
    return '<span class="' + esc(c.spark) + '" data-el="' + id + '"><span class="' + esc(c.sparkLabel) + '">' + label + '</span>'
      + (sparkline ? sparkline(values, spec.history) : '') + '<span class="' + esc(c.sparkVal) + '">' + esc(value || '—') + '</span></span>';
  }
  return '<div class="' + esc(c.glance) + '">'
    + spark('CPU', spec.cpuSeries, glance.cpu, el.cpu) + spark('MEM', spec.memSeries, glance.mem, el.mem)
    + (glance.power ? '<span class="' + esc(c.glanceFact) + '">' + esc(glance.power) + '</span>' : '')
    + (glance.tasks ? '<span class="' + esc(c.glanceFact) + '">' + esc(glance.tasks) + '</span>' : '')
    + '</div>';
}

/** One overflow item. The label and the danger flag are the view model's; the handler is the page's. */
function machinesCardOverflowItemHtml(item, spec, el, classes, acts) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var action = item.id === 'remove' ? 'remove' : item.id === 'upgrade' ? 'upgrade' : 'hidden';
  return '<button type="button" class="' + esc(c.btn) + (item.danger ? ' ' + esc(c.danger) : '') + '"'
    + (el && el[item.id] ? ' data-el="' + el[item.id] + '"' : '') + machinesCardAct(acts, action, spec) + '>' + esc(item.label) + '</button>';
}

/** Row 3: New session here (primary) · Favorite · ⋯ {Hide/Show, Upgrade connection, Remove}. */
function machinesCardActionsHtml(card, spec, el, classes, acts) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var items = (card && Array.isArray(card.overflow)) ? card.overflow : [];
  var overflow = items.length
    ? '<details class="' + esc(c.overflow) + '"><summary class="' + esc(c.overflowBtn) + '" title="More actions" aria-label="More actions">⋯</summary>'
      + items.map(function (item) { return machinesCardOverflowItemHtml(item, spec, el.overflow, classes, acts); }).join('') + '</details>'
    : '';
  return '<div class="' + esc(c.actions) + '">'
    + '<button type="button" class="' + esc(c.primary) + '" data-el="' + el.new + '"' + machinesCardAct(acts, 'newSession', spec) + '>New session here</button>'
    + '<button type="button" class="' + esc(c.fav) + '" data-el="' + el.fav + '" aria-pressed="' + (spec.favorite ? 'true' : 'false') + '"'
    + ' title="Favorite — shown first in the picker"' + machinesCardAct(acts, 'favorite', spec) + '>'
    + (spec.favorite ? '★ Favorite' : '☆ Favorite') + '</button>' + overflow + '</div>';
}

/**
 * The fact row. The desktop page publishes its own `machinesStatBlock` (`<dt>`/`<dd>`); a
 * surface without that page — the phone — gets this table-driven one, whose markup its stylesheet and
 * specs already read. ONE row builder, so the two surfaces can only differ in their class names.
 */
function machinesVmStatBlock(classes) {
  var page = machinesVmShared('machinesStatBlock');
  if (typeof page === 'function') return page;
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  return function (label, value, title) {
    if (!value) return '';
    var l = c.factLabelEl || 'dt';
    var v = c.factValueEl || 'dd';
    return '<div class="' + esc(c.fact) + '">'
      + '<' + l + (c.factLabel ? ' class="' + esc(c.factLabel) + '"' : '') + '>' + esc(label) + '</' + l + '>'
      + '<' + v + (c.factValue ? ' class="' + esc(c.factValue) + '"' : '') + (title ? ' title="' + esc(title) + '"' : '') + '>' + value + '</' + v + '>'
      + '</div>';
  };
}

/** The fact list: Power/Tasks are on the glance row and Internet access is in Access. */
function machinesCardFactsHtml(sample, factsEl, classes) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var stat = machinesVmStatBlock(classes);
  var memCtm = machinesVmShared('machineMemoryCtmFactsHtml');
  if (!stat) return '';
  return '<dl class="' + esc(c.facts) + '" data-el="' + factsEl + '">'
    + stat('Load', sample && sample.load1 != null ? esc(Number(sample.load1).toFixed(2)) : '')
    + stat('Cores', sample && sample.cores != null ? esc(String(sample.cores)) : '')
    + stat('Disk free', sample ? esc(machinesVmBytes(sample.diskFreeBytes)) : '')
    + stat('GPU', esc(machinesVmShared('machineGpuText') ? machinesVmShared('machineGpuText')(sample && sample.gpu) : ''))
    + (memCtm ? memCtm(sample, stat, esc) : '') + '</dl>';
}

/** the away fix as its own Details line — the script path never reaches visible text. */
function machinesCardAwayNoteHtml(machine, classes) {
  var c = machinesCardClasses(classes);
  var reason = machine && machine.awayReason;
  var text = reason === 'no_away_path' ? 'Not reachable away from home — no away path is set up on the hub yet.'
    : reason === 'away_path_down' ? 'Not reachable — the away path is set up, but this machine’s tunnel or forward is down.' : '';
  return text ? '<div class="' + machinesVmEscape()(c.awayNote) + '" data-el="B9">' + machinesVmEscape()(text) + '</div>' : '';
}

/**
 * the LAN-key identity
 * ALARM. It renders only for a row whose pinned LAN dial met a DIFFERENT leaf and whose key is not
 * proven — the three raw fields the served row carries (`card.lanKey`: `state` | `spki` | `code`).
 *
 * "Which states are an alarm" is decided HERE, beside the markup it drives (and beside the ONE write it
 * offers, machinesCardLanRepin), so no second copy of that rule can drift: `'changed'`/`'unproven'`
 * alarm, anything else (`'repinned'`, `''`) means the key was proven anew and the card is normal.
 *
 * It says what is wrong ("LAN key changed — not proven"), and, for a REFUSED proof, the verdict code
 * ("· proof refused: lan_key_proof_invalid") — the alarm a reader must not miss. It shows the first 12
 * hex of the presented leaf so the owner can compare it with the box out of band (never the whole pin
 * as a copyable string), and offers the ONE action: Re-verify, which re-runs the member-key proof.
 *
 * There is deliberately NO "trust anyway": an unproven key is never adopted, and a refusal has no
 * override. `''` on a healthy card, so nothing changes for a row whose key is not in doubt.
 */
function machinesCardLanKeyHtml(card, spec, classes, acts) {
  var key = card && card.lanKey ? card.lanKey : null;
  var state = key ? machinesVmText(key.state) : '';
  if (state !== 'changed' && state !== 'unproven') return '';
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var code = machinesVmText(key.code);
  var prefix = machinesVmText(key.spki).slice(0, 12);
  var text = 'LAN key changed — not proven';
  if (state === 'unproven' && code) text += ' · proof refused: ' + code;
  return '<div class="' + esc(c.lanWarn) + '" data-lan-key-state="' + esc(state) + '">'
    + '<span data-lan-key-text>' + esc(text) + '</span>'
    + (prefix ? ' <code data-lan-key-spki>' + esc(prefix) + '</code>' : '')
    + ' <button type="button" class="' + esc(c.btn) + '"' + machinesCardAct(acts, 'lanRepin', spec) + '>Re-verify</button>'
    + '</div>';
}

/**
 * a stale machine's quiet card note — the view model's own `card.staleNote`
 * ("Not seen since Jan 2, 9:15 AM PT. Remove it if it's gone for good." / "Never connected. Remove it
 * if you don't need it."), rendered dim (the `stale` class token), never red, with the EXISTING
 * Remove action the overflow menu already carries (`machinesCardAct 'remove'` — the desktop inline
 * handler, the phone's `data-machine-remove` hook). '' on a card seen in the last 24 h, so nothing
 * changes for a live machine.
 */
function machinesCardStaleNoteHtml(card, spec, classes, acts) {
  var note = card && card.staleNote ? card.staleNote : null;
  if (!note || !machinesVmText(note.text)) return '';
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  return '<div class="' + esc(c.stale) + '" data-stale-note="1">' + esc(note.text)
    + (note.action === 'remove' ? ' <button type="button" class="' + esc(c.btn) + '"' + machinesCardAct(acts, 'remove', spec) + '>Remove</button>' : '')
    + '</div>';
}

/**
 * the alarm's ONE write — `POST /api/machines/:id/lan-repin`, the member-key proof re-run
 * for the card the clicked "Re-verify" sits on, then a repaint. It replaces the operator's
 * `sqlite3` pin write, and it lives with the button that renders it, so a card cannot grow the control
 * without the write.
 *
 * Reached from the ONE delegated `data-fleet-action` dispatcher both surfaces already bind
 * (`machinesFleetAction`), which reads this global at CALL time, so neither page file carries a line.
 *
 * A refusal is NEVER overridable and never a silent no-op: the toast names it in plain words (— a
 * visible string never carries a raw server code), and the refreshed row carries the served verdict, so
 * the card's own alarm keeps saying "proof refused: <code>". The id comes from the clicked node's own
 * `[data-machine-id]` card; a page that passes the row id through `data-machine-id` wins over the walk.
 * @returns {Promise<boolean>|false} false when the page handed no request seam or no id — click inert
 */
function machinesCardLanRepin(caps, node, machineId) {
  var c = machinesVmIsRecord(caps) ? caps : {};
  var card = node && typeof node.closest === 'function' ? node.closest('[data-machine-id]') : null;
  var id = machinesVmText(machineId) || (card && typeof card.getAttribute === 'function' ? machinesVmText(card.getAttribute('data-machine-id')) : '');
  if (!id || typeof c.request !== 'function') return false;
  function again() { return typeof c.reload === 'function' ? c.reload() : false; }
  return Promise.resolve(c.request('/api/machines/' + encodeURIComponent(id) + '/lan-repin', { method: 'POST' }))
    .then(function () {
      if (typeof c.toast === 'function') c.toast('LAN key re-verified.');
      return again();
    })
    .catch(function (error) {
      // REPORT: a refused proof is an identity alarm — say so in plain words, then repaint (the row
      // carries the code). Desktop hands back `{ok:false, code}`, the phone rejects with `.payload`.
      var e = machinesVmIsRecord(error) ? error : {};
      var body = machinesVmIsRecord(e.payload) ? e.payload : {};
      var code = machinesVmText(e.code) || machinesVmText(body.code) || machinesVmText(body.error);
      if (typeof c.toast === 'function') {
        c.toast(typeof machinesErrorText === 'function'
          ? machinesErrorText(code, 'The box could not prove the new LAN key.')
          : 'The box could not prove the new LAN key.');
      }
      return again();
    });
}

/** the fleet/update line with the build sha moved out of the visible text. */
function machinesCardFleetHtml(machine, classes) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var fleet = machinesVmShared('machineFleetLine');
  var line = fleet ? fleet(machine) : null;
  if (!line) return '';
  var visible = machinesVmText(line.text).replace(/\s*·\s*[0-9a-f]{7}\b/g, '').replace(/\b[0-9a-f]{7}\b/g, 'the new build');
  return '<div class="' + esc(c.fleet) + '" data-el="B10" data-fleet-tone="' + esc(line.tone) + '" title="' + esc(line.title || '') + '"'
    + ' data-technical="' + esc(line.text || '') + '">' + esc(visible) + '</div>';
}

/**
 * the credential in plain words, as the Connection group's `key` row VALUE — the
 * "Connected with" prefix is gone (the row's own `<dt>` says what this is), the Upgrade button stays.
 * The `<dd>` wrapper is the row's, so this returns inline HTML only and carries no class of its own.
 */
function machinesCardCredentialHtml(m, credential, classes, acts) {
  var esc = machinesVmEscape();
  if (credential === 'pool') return esc('Pool key');
  if (credential === 'env') {
    return esc('Older one-way key ')
      + '<button type="button" class="' + esc(machinesCardClasses(classes).btn) + '"' + machinesCardAct(acts, 'upgrade', { machineId: String(m && m.instanceId || ''), upgradeUrl: String(m && m.url || '') }) + '>Upgrade connection</button>';
  }
  return esc('None yet');
}

// the card installs NO listeners of its own: the row's placement and its Escape/dismissal behaviour
// are the ONE shared watcher's, installed by
// public/js/machine-pool-shared.js at load (machineInfoTipWatch) — a per-card escape that marked every
// `.machine-info` in the document would leave other cards unable to show their tooltip on
// focus until the pointer left. The phone card, which shares this code path, gets the same watcher.

/**
 * the card's ONE
 * freshness affordance, replacing the "stats stale" pill (data-el B7) and the "History delayed" chip.
 * It renders the shared ⓘ and nothing else — the always-visible freshness line is the card's own
 * status line (machines-view-model.js machinesCardStatus, rule 6) — so a stale card reads one text
 * plus one icon. '' when there is nothing to say, so a healthy card keeps its old shape.
 *
 * The tooltip lines are: the stats age; the chart history when it is the cached copy
 * (machineHistoryNoteHtml, which now returns the LINE); and, for a row this hub has never read, the
 * fact itself (— never "older version" about a manifest nobody fetched).
 */
function machinesCardFreshnessHtml(m, history, now, classes, el) {
  var row = machinesVmIsRecord(m) ? m : {};
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var icon = machinesVmShared('machineInfoIconHtml');
  if (!icon) return '';
  var lines = [];
  var statsAt = machinesVmNum(row.stats && row.stats.checkedAt);
  var staleMs = machinesVmNum(machinesVmSharedValue('MACHINE_STATS_STALE_MS')) || 3 * 60000;
  var unreachable = machinesVmText(row.health || 'unknown').toLowerCase() !== 'reachable';
  var ago = machinesVmShared('machineAgoText');
  if (statsAt > 0 && (unreachable || machinesVmNum(now) - statsAt > staleMs)) {
    lines.push('Stats last read ' + (ago ? ago(statsAt, machinesVmNum(now)) : 'a while ago') + '.');
  }
  var historyNote = machinesVmShared('machineHistoryNoteHtml');
  if (historyNote) {
    var note = historyNote(history);
    if (note) lines.push(note);
  }
  if (!row.build && !row.hub && !machinesVmText(row.hostname)) lines.push('Not read by this hub since it started');
  var html = icon(lines, {
    id: 'machine-info-tip-' + machinesVmText(row.instanceId).replace(/[^A-Za-z0-9_-]/g, '-'),
    label: lines.length + ' machine notice' + (lines.length === 1 ? '' : 's'),
  });
  if (!html) return '';
  return '<div class="' + esc(c.note) + '"' + (el ? ' data-el="' + esc(el) + '"' : '') + '>' + html + '</div>';
}

function machinesCardDetailsHtml(m, history, sample, el, now, classes) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var isSelf = el === MACHINES_CARD_ELS.self;
  var id = machinesVmText(m.instanceId);
  return machinesCardFactsHtml(sample, el.facts, classes)
    + (isSelf
      ? (id ? '<div class="' + esc(c.technical) + '" data-technical data-el="A6">' + esc(id) + '</div>' : '')
      // the member row's id moved OUT of the card head and INTO the Details fold —
      // the fold is where the owner reads facts, and an id in it never reads as the machine's name.
      : ((id ? '<div class="' + esc(c.technical) + '" data-technical>' + esc(id) + '</div>' : '') // machine-id-ok: the Details fold is the id's own home (its os/arch note is a separate row)
        + ((m.os || m.arch) ? '<div class="' + esc(c.os) + '" data-el="B6">' + esc([m.os, m.arch].filter(Boolean).join('/')) + '</div>' : '')))
    + machinesCardFreshnessHtml(m, history, now, classes, isSelf ? 'A7' : 'B8')
    + (isSelf ? '' : machinesCardAwayNoteHtml(m, classes) + machinesCardFleetHtml(m, classes));
}

/**
 * The box-DB copy
 * freshness lines for ONE box's card, rendered in the Details section. ONE line per DB: "copy as of
 * <short PT time> (<age>) — <outcome>"; a db the box has no ledger row for is shown plainly ("no copy
 * yet"), never dropped (the red line). `card.replicas` is the view model's own filter of
 * `/api/pool/replicas`; absent/empty ⇒ no block, so a card with no replica read is byte-identical to
 * before. Every printed value is escaped; the time comes from the Pacific formatter.
 */
function machinesCardReplicasHtml(card, classes) {
  var rows = card && Array.isArray(card.replicas) ? card.replicas : [];
  if (!rows.length) return '';
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  function ageText(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    var s = Math.floor(ms / 1000);
    if (s < 60) return s + 's old';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm old';
    var h = Math.floor(m / 60);
    if (h < 48) return h + 'h old';
    return Math.floor(h / 24) + 'd old';
  }
  var lines = rows.map(function (r) {
    var row = machinesVmIsRecord(r) ? r : {};
    var db = machinesVmText(row.db_name);
    if (!db) return '';
    var outcome = machinesVmText(row.outcome);
    if (outcome === 'missing') return '<div class="' + esc(c.note) + '" data-replica="' + esc(db) + '">' + esc(db) + ' — no copy yet</div>';
    var when = machinesVmPacificTime(machinesVmNum(row.as_of_ms));
    var age = ageText(machinesVmNum(row.age_ms));
    var detail = when ? 'copy as of ' + when + (age ? ' (' + age + ')' : '') : 'copy time unknown';
    var tail = outcome ? ' — ' + outcome : '';
    if (row.error_code) tail += ' · ' + machinesVmText(row.error_code);
    return '<div class="' + esc(c.note) + '" data-replica="' + esc(db) + '">' + esc(db) + ' — ' + esc(detail + tail) + '</div>';
  }).filter(Boolean);
  return lines.length ? '<div data-replicas>' + lines.join('') + '</div>' : '';
}

/** Agents & skills (box cards): the Agents fact, sign-in, Skills, Models, sign-in-too. */
function machinesCardAgentsHtml(m, classes) {
  function page(name) { return machinesVmShared(name); }
  var stat = machinesVmStatBlock(classes);
  var esc = machinesVmEscape();
  var signIn = page('machinesPageSignInHtml');
  var skills = page('machinesPageSkillsRowHtml');
  var models = page('machinesPageModelsRowHtml');
  var too = page('machinesPageSignInRowHtml');
  var agentText = machinesVmShared('machineAgentText');
  return (stat ? stat('Agents', esc(agentText ? agentText(m.agents, m.agentPresence) : '')) : '')
    + '<div data-el="B14">' + (signIn ? signIn(m) : '') + '</div>'
    + '<div data-el="B15">' + (skills ? skills(m) : '') + '</div>'
    + '<div data-el="B16">' + (models ? models(m) : '') + '</div>'
    + '<div data-el="B22">' + (too ? too(m) : '') + '</div>';
}

// ── "Turn on internet access" — ONE control + the member's step list ─────
// The card renders this
// from the member's OWN relay state (`machine.relay = {state, steps:[{id,status,detail}]}`), which the
// page reads from the hub route `GET /api/hub-bridge/members/<machine>/relay-setup-state`. The card
// stays pure: no fetch, no clock, no DOM — it only formats whatever the row carries.
//
// The flag mirrors the server's (`CTM_RELAY_HUB_SETUP`, default ON in source) the way every other
// client flag does (public/js/apply-span.js): an explicit `false` global turns it off, and anything
// else — including a page that never set it — renders the control.
var MACHINES_RELAY_STEP_LABELS = Object.freeze({
  managed_record: 'Adopt the enrollment already on this machine',
  enrollment: 'Enroll this machine with the invitation',
  consent: 'Record your consent',
  service: 'Install the background service',
  running: 'Start the service',
  dns: 'Publish the DNS/CAA record',
  certificate: 'Get the certificate',
});

/** the client mirror of `CTM_RELAY_HUB_SETUP`, default ON in source. */
function machinesRelayHubSetupEnabled() {
  return typeof globalThis === 'undefined' || globalThis.CTM_RELAY_HUB_SETUP !== false;
}

// a step's own `detail` is an INTERNAL code from the member's state machine
// (plugins/relay/src/one-step-setup.js). The card keeps codes out of the DOM text, so the code rides
// `data-code` and the reader gets a sentence. The member's refusal fixes (plugins/relay/src/
// setup-fixes.js `fixFor`) word FAILURES rather than step provenance and cover only a few of these
// codes — every other one would read "no recorded fix" — so this small map is the client's own, the
// same shape as the hub-code map public/js/machines-relay-setup.js already carries.
var MACHINES_RELAY_STEP_DETAIL_TEXT = Object.freeze({
  already_enrolled: 'This machine already has an enrollment.',
  already_on: 'Relay use is already switched on here.',
  already_installed: 'The background service is already installed.',
  running: 'The background service is already running.',
  job_loaded: 'The background service is loaded.',
  migrated_legacy_config: 'An older relay configuration was moved to the current one.',
  adopted_client_enrollment: 'The enrollment already on this machine was adopted.',
  consent_recorded: 'Your consent was recorded.',
  service_installed: 'The background service was installed.',
  dns_verified: 'The DNS record is in place.',
  cert_issued: 'The certificate was issued.',
  no_client_config: 'There is no relay configuration on this machine yet.',
  adoption_pending: 'The enrollment already on this machine has not been adopted yet.',
  disabled_by_user: 'Relay use is switched off on this machine.',
  relay_not_enrolled: 'This machine is not enrolled with the relay yet.',
  not_enrolled: 'This machine is not enrolled with the relay yet.',
  enrollment_pending: 'The enrollment has not run yet.',
  would_enable: 'Relay use would be switched on for this machine.',
  policy_off: 'Relay use is switched off by policy on this machine.',
  relay_client_unavailable: 'The relay client is missing from this installation.',
  not_installed: 'The background service is not installed yet.',
  stale_path: 'The background service points at a program that is gone.',
  not_loaded: 'The background service is not loaded yet.',
  relay_dns_account_pending: 'The certificate client has not registered its account yet.',
  relay_dns_not_verified: 'The DNS record is not visible yet.',
  caa_unpublished: 'The CAA record is not published yet.',
  relay_cert_pending: 'No certificate has been issued yet.',
  relay_cert_expired: 'The certificate has expired and needs renewing.',
  // The codes one-step-setup.js copies through from its own setup helpers (the adoption reasons in
  // plugins/relay/src/setup/parts/01-relay-usage.js and policy.js `adoptionDecision`).
  relay_settings_corrupt: 'The relay settings on this machine cannot be read.',
  relay_settings_instance_mismatch: 'The relay settings on this machine belong to a different installation.',
  other_instance: 'Another installation on this machine is already using the relay client.',
  write_failed: 'Memda could not write the relay configuration on this machine.',
  invalid_hostname: 'The name this machine would use is not a valid hostname.',
  hostname_mismatch: 'The relay client here is enrolled under a different name than this machine expects.',
  client_not_ready: 'The relay client has not reported in yet.',
  instance_unavailable: 'Memda could not tell which installation it is.',
  disabled: 'Relay use is switched off in this build.',
});
// the same raw-code shape public/js/machines-view-model.js refuses to render.
var MACHINES_RELAY_RAW_CODE_RE = /\b[a-z]+(_[a-z0-9]+)+\b/;

/** the plain sentence for a step's own `detail`; '' for a code this build cannot word. */
function machinesRelayStepDetailText(detail) {
  var text = machinesVmText(detail);
  if (!text) return '';
  if (Object.prototype.hasOwnProperty.call(MACHINES_RELAY_STEP_DETAIL_TEXT, text)) return MACHINES_RELAY_STEP_DETAIL_TEXT[text];
  // Already prose (the member sent a reason, not a code) — show it as written; a code stays out of the
  // DOM text and rides `data-code` instead.
  return MACHINES_RELAY_RAW_CODE_RE.test(text) ? '' : text;
}

/**
 * the folded step list — `<details data-relay-steps data-el="B30">` with a summary that
 * carries the count ("Setup steps · N to do") and one `li` per visible step (status not done/skipped).
 * The `li` text is the step's label; a failed step adds " — failed". The pending word "to do" is gone
 * (the summary says it). A step's own detail sentence appears ONLY on a failed step and on the FIRST
 * pending step — 7 rows no longer repeat 3 sentences. Every step that carries a code keeps it on
 * `data-code`, failed or not. `opts.open` folds the list open when the caller saw a `relay.failure`.
 */
function machinesCardRelayStepsHtml(steps, esc, c, opts) {
  var o = opts || {};
  var list = Array.isArray(steps) ? steps : [];
  var visible = list.filter(function (step) {
    var s = machinesVmIsRecord(step) ? step : {};
    var status = machinesVmText(s.status) || 'pending';
    return status !== 'done' && status !== 'skipped';
  });
  if (!visible.length) return '';
  var sawFailed = false;
  var firstPendingSeen = false;
  var items = visible.map(function (step) {
    var s = machinesVmIsRecord(step) ? step : {};
    var id = machinesVmText(s.id);
    // An unmeasurable status reads as the pending word, never as a raw token.
    var status = machinesVmText(s.status) || 'pending';
    var failed = status === 'failed';
    if (failed) sawFailed = true;
    var label = MACHINES_RELAY_STEP_LABELS[id] || id || 'Step';
    var code = machinesVmText(s.detail);
    // the detail sentence is shown on a failed step, and on the first pending step only.
    var showDetail = failed || !firstPendingSeen;
    if (!failed) firstPendingSeen = true;
    var text = showDetail ? machinesRelayStepDetailText(code) : '';
    return '<li data-step="' + esc(id) + '" data-step-status="' + esc(status) + '"'
      + (code ? ' data-code="' + esc(code) + '"' : '') + '>'
      + esc(label) + (failed ? ' — failed' : '')
      + (text ? '<span class="' + esc(c.note) + '"> ' + esc(text) + '</span>' : '') + '</li>';
  });
  var open = o.open === true || sawFailed;
  return '<details data-relay-steps data-el="B30"' + (open ? ' open' : '') + '>'
    + '<summary>Setup steps · ' + visible.length + ' to do</summary>'
    + '<ul>' + items.join('') + '</ul>'
    + '</details>';
}

/**
 * for a member whose relay state is not `ready`, ONE "Turn on internet access" control plus the
 * state's step list; `''` when the feature flag is off, when the row carries no relay state
 * (the page has not read it), or when the state IS `ready` (nothing to do).
 *
 * "Internet access" has ONE owner on a card — the access fact row
 * (public/js/machine-access-shared.js `machineRemoteAccessView` / `machineAccessFactHtml`). When that
 * row already reads "Enabled · connected" this block is NOT rendered, so a machine is never offered a
 * control for something the row says is already on, and the block carries no second "Internet access"
 * label of its own. The block drops the state-label span and the "Open Setup → Access" link: the
 * row's own label and its ONE link carry those meanings, and the steps fold under a summary.
 *
 * The control carries the delegated hook `data-machine-relay-setup` (the member's instance id) and NO
 * inline handler: the click handler lives in `public/js/machines-relay-setup.js`
 * (`machinesRelaySetupClick`, bound on the panel) for both the desktop and the phone, which is where
 * every other card action's handler lives.
 */
function machinesCardRelaySetupHtml(machine, opts) {
  var o = opts || {};
  if (!machinesRelayHubSetupEnabled()) return '';
  var esc = machinesVmEscape();
  var c = machinesCardClasses(o.classes);
  var row = machine || {};
  var relay = machinesVmIsRecord(row.relay) ? row.relay : null;
  if (!relay) return '';
  var state = machinesVmText(relay.state) || 'unknown';
  if (state === 'ready') return '';
  // The SAME field the card's access fact row prints: its state, read through the same view function.
  var accessView = machinesVmShared('machineRemoteAccessView');
  if (accessView && machinesVmText(accessView(row, {}).state) === 'connected') return '';
  var id = machinesVmText(row.instanceId);
  var failure = machinesVmIsRecord(relay.failure) ? relay.failure : null;
  return '<div class="' + esc(c.note) + '" data-el="B29" data-relay-setup="' + esc(state) + '">'
    + '<button type="button" class="' + esc(c.primary) + '" data-machine-relay-setup="' + esc(id) + '"'
    + (id ? '' : ' disabled') + '>Turn on internet access</button>'
    + (failure && (failure.message || failure.fix)
      ? '<div data-relay-failure>' + esc(machinesVmText(failure.message))
        + (failure.fix ? ' ' + esc(machinesVmText(failure.fix)) : '') + '</div>'
      : '')
    + machinesCardRelayStepsHtml(relay.steps, esc, c, { open: !!failure })
    + '</div>';
}

/**
 * which card owns the internet-access fact — the ONE gate the whole row reads.
 *   'coordinator'  the assignment names this card's machine as the coordinator
 *   'not-needed'   a coordinator is assigned and this card is not it
 *   'unassigned'   no coordinator is assigned at all
 */
function machinesCardAccessRole(m, facts) {
  var coordinatorIdOf = machinesVmShared('machineCoordinatorId');
  var coordinatorId = coordinatorIdOf ? machinesVmText(coordinatorIdOf(facts || {})) : '';
  if (!coordinatorId) return 'unassigned';
  return machinesVmText(m && m.instanceId) === coordinatorId ? 'coordinator' : 'not-needed';
}

/**
 * One Connection-group row.
 * `label` is plain text, `value` is already-escaped HTML. `opts.net` ({state, scope}) adds the styling
 * hooks the internet fact has always carried (the row's `data-net-state`, in that attribute order — the
 * stylesheets and the net-fact specs both read them); `opts.attrs` is an extra already-escaped
 * attribute string for the hooks a single row owns (the reached row's `data-reach-path`).
 */
function machinesCardAccessRowHtml(key, label, valueHtml, c, el, opts) {
  var esc = machinesVmEscape();
  var o = opts || {};
  var net = o.net || null;
  return '<div class="' + esc(c.fact) + '" data-access-row="' + esc(key) + '"'
    + (el ? ' data-el="' + esc(el) + '"' : '')
    + (o.attrs ? ' ' + o.attrs : '')
    + (net ? ' data-net-state="' + esc(net.state) + '" data-net-scope="' + esc(net.scope) + '"' : '')
    + '><dt>' + esc(label) + '</dt><dd>' + valueHtml + '</dd></div>';
}

/**
 * the `reached` row — the sentence (`machineReachSentence`), plus " · checked <ago>"
 * when the row carries a probe path. This ONE row replaces the old reach line, the net fact's
 * "Reached from here via …" span and the separate B5 note: one statement of how this page
 * reaches the machine. The row keeps its element id B25 (A17 on this machine's own card).
 */
function machinesCardReachedRowHtml(m, self, now, c, facts) {
  var esc = machinesVmEscape();
  var row = m || {};
  var sentenceOf = machinesVmShared('machineReachSentence');
  var text = sentenceOf ? machinesVmText(sentenceOf(row, facts || {}, { self: self === true })) : '';
  var probe = row.lastProbePath && typeof row.lastProbePath === 'object' ? row.lastProbePath : null;
  var checkedAt = probe ? Number(probe.checkedAt) : 0;
  if (checkedAt) {
    var agoOf = machinesVmShared('machineAgoText');
    var ago = agoOf ? machinesVmText(agoOf(checkedAt, now)) : '';
    if (ago) text = (text ? text + ' · ' : '') + 'checked ' + ago;
  }
  var kind = self === true ? 'self' : (probe ? machinesVmText(probe.kind) : '');
  return machinesCardAccessRowHtml('reached', 'Reached', esc(text), c, self === true ? 'A17' : 'B25',
    { attrs: 'data-reach-path="' + esc(kind || 'none') + '"' });
}

/**
 * The access VIEW a card's internet row prints: the self card reads its own /api/access/status read,
 * a box the methods off its /api/machines row. `null` in a realm without machine-access-shared.js.
 */
function machinesCardAccessViewHtmlValue(row, self, now, scope) {
  var pick = machinesVmShared('machinePickAccessMethod');
  if (self === true) {
    var selfOf = machinesVmShared('machineSelfAccessView');
    if (!selfOf) return null;
    var status = row && row.accessStatus && typeof row.accessStatus === 'object' ? row.accessStatus : null;
    var methods = status && Array.isArray(status.methods) ? status.methods : [];
    return selfOf(pick ? pick(methods) : null, { now: now, scope: scope });
  }
  var remoteOf = machinesVmShared('machineRemoteAccessView');
  return remoteOf ? remoteOf(row || {}, { now: now }) : null;
}

/**
 * the `internet` row — exactly ONE owner per card.
 *   not-needed   "Not needed — reached through <name>": no relay state, no timestamp, no link and no
 *                setup control (the one-coordinator rule, enforced for the whole row). The name
 *                falls back to "the coordinator" for an id this page cannot resolve.
 *   otherwise    the access VIEW: `label · detail · timestampText` (no probe path — the reached row
 *                owns that now), the view's ONE link and its note/diagnostics, then — box cards only —
 *                the existing relay setup control (reshapes it).
 * The row's element id is B26 (A18 on this machine's own card).
 */
function machinesCardInternetRowHtml(m, self, now, c, classes, acts, facts, role) {
  var esc = machinesVmEscape();
  var row = m || {};
  var f = facts || {};
  var el = self === true ? 'A18' : 'B26';
  var netScope = self === true ? 'self' : 'remote';
  if (role === 'not-needed') {
    // machineCoordinatorName is '' for an unresolvable id, so the sentence reads "the coordinator".
    var nameOf = machinesVmShared('machineCoordinatorName');
    var name = (nameOf ? machinesVmText(nameOf(f)) : '') || 'the coordinator';
    return machinesCardAccessRowHtml('internet', 'Internet access', esc('Not needed — reached through ' + name),
      c, el, { net: { state: 'not-needed', scope: netScope } });
  }
  var v = machinesCardAccessViewHtmlValue(row, self, now, machinesVmText(c.netScope) || undefined);
  var relay = self !== true ? machinesCardRelaySetupHtml(row, { classes: classes }) : '';
  // No view (a realm without machine-access-shared.js) and nothing to set up: there is no internet
  // fact to state, so the row is omitted rather than printed empty. The box card's relay control is
  // still content, so a row that carries it keeps its place.
  if (!v && !relay) return '';
  var view = v || {};
  var parts = [machinesVmText(view.label), machinesVmText(view.detail), machinesVmText(view.timestampText)]
    .filter(function (part) { return part !== ''; });
  var value = esc(parts.join(' · '));
  if (view.href) value += ' <a href="' + esc(String(view.href)) + '">' + esc(machinesVmText(view.actionLabel) || 'Manage') + '</a>';
  if (view.note) value += ' <span data-net-note>' + esc(String(view.note)) + '</span>';
  if (view.diagnostics) value += ' <span data-net-note>' + esc(String(view.diagnostics)) + '</span>';
  value += relay;
  return machinesCardAccessRowHtml('internet', 'Internet access', value, c, el,
    { net: { state: machinesVmText(view.state) || 'unknown', scope: netScope } });
}

/**
 * +: the `phone` row — the coordinator's card only, and
 * only when the ONE shared line (`renderPhoneOriginLine`) renders a sentence. That line takes the
 * FACT, and this is the one place the fact is chosen: on THIS machine it is the local follow verdict
 * (`facts.selfHub.phoneOrigin`); on every other hub it is the fact the coordinator published in its
 * own manifest (`row.hub.phoneOrigin`). Both cards therefore read through the same renderer.
 */
function machinesCardPhoneRowHtml(row, self, now, facts, role, c, esc) {
  if (role !== 'coordinator') return '';
  var lineOf = machinesVmShared('renderPhoneOriginLine');
  if (!lineOf) return '';
  var f = facts || {};
  var selfHub = f.selfHub && typeof f.selfHub === 'object' ? f.selfHub : null;
  var hub = row && row.hub && typeof row.hub === 'object' ? row.hub : null;
  var fact = self === true
    ? (selfHub ? selfHub.phoneOrigin : null)
    : (hub && hub.phoneOrigin ? hub.phoneOrigin : null);
  var nameOf = machinesVmShared('machineCoordinatorName');
  var name = machinesVmText(row && row.displayName) || (nameOf ? machinesVmText(nameOf(f)) : '');
  // `required`: this card IS the coordinator, so a missing fact is news ("follow check not running").
  var sentence = machinesVmText(lineOf(fact, now, { self: self === true, name: name, required: true }));
  if (!sentence) return '';
  // The row's <dt> already reads "Phone URL", so the shared line's own prefix is stripped and the
  // value reads on its own: "phone.example → this machine", "Moving here…", "Follow check not
  // running (last checked 4m ago)". The shared presenter keeps its prefix for whole-line surfaces.
  var text = sentence.replace(/^Phone URL:?\s*/, '');
  if (!text) return '';
  // A sentence is sentence-cased ("Moving here…"); a hostname value ("<host> → this machine") is left
  // verbatim — capitalizing it would read "Phone.example".
  if (!/^\S+ → /.test(text)) text = text.charAt(0).toUpperCase() + text.slice(1);
  return machinesCardAccessRowHtml('phone', 'Phone URL', esc(text), c, '');
}

/**
 * the Connection group — its title, then one row per fact, in order: how this page
 * reaches the machine, its internet access, its key (box cards) and the phone URL (the coordinator).
 * The two conditional warnings live under the `<dl>` (they are notes, not facts), and the Permissions
 * group is the caller's.
 */
function machinesCardConnectionHtml(m, self, now, classes, acts, facts) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var row = m || {};
  var f = facts || {};
  var role = machinesCardAccessRole(row, f);
  var rows = [
    machinesCardReachedRowHtml(row, self, now, c, f),
    machinesCardInternetRowHtml(row, self, now, c, classes, acts, f, role),
  ];
  if (self !== true) {
    // the key row is omitted for a reach row with no credential — it is reached through a link
    // so "None yet" would be a lie (today's rule, kept).
    var credential = machinesVmText(row.peerCredential || 'missing');
    if (!(machinesVmText(row.transport) === 'reach' && credential === 'missing')) {
      rows.push(machinesCardAccessRowHtml('key', 'Key', machinesCardCredentialHtml(row, credential, classes, acts), c, ''));
    }
  }
  var phone = machinesCardPhoneRowHtml(row, self, now, f, role, c, esc);
  if (phone) rows.push(phone);
  return '<div class="' + esc(c.accessGroupTitle) + '">Connection</div>'
    + '<dl class="' + esc(c.accessFacts) + '" data-access-group="connection">' + rows.join('') + '</dl>';
}

/**
 * Access: ONE Connection group — how this page reaches the machine, its
 * internet access, its key and the phone URL — then, on box cards, the Permissions group.
 *
 * The self card carries no trust select (its policy is per OTHER machine) and no grant rows; its
 * open asks lead the card in the "Waiting for you" region instead.
 */
/**
 * (3): the machine's OWN permission asks, as a group on its card — title, then one row
 * per item. '' unless that module is loaded AND this machine owns at least one permission item, so every
 * other card stays byte-identical. The item rows come from the merged owner-ask view the need-you inbox
 * already holds (the same list public/js/machine-pool-shared.js reads), filtered to this machine's id.
 */
function machinesCardPermissionGroupHtml(row, classes, opts) {
  var api = machinesCardPermission
    || (typeof globalThis === 'object' && globalThis ? globalThis.CtmOwnerAskPermission : null);
  if (!api || typeof api.permissionAskGroupHtml !== 'function') return '';
  var asksOf = machinesVmShared('hubBridgeOwnerAsks');
  // requirement 3 (phone copy scan): the group's own title is NO LONGER a literal in the shared
  // module — it arrives from the DESKTOP-only caller (public/js/app/machines-page.js). A surface that
  // names no title (the phone's public/m/machines.js) renders no group, so no "Mac" copy rides a
  // phone-loaded file. `rowUrl` stays the module's own page-global fallback.
  var o = opts && typeof opts === 'object' ? opts : {};
  return api.permissionAskGroupHtml(row, classes, machinesVmEscape(), asksOf ? asksOf() : [], {
    groupTitle: o.permissionGroupTitle,
    // the hub's own quiet line for a DECLINED permission — one muted line, no button. It
    // rides the same merged view as the asks, so a hub without it renders exactly what it did before.
    permissionNotes: machinesCardPermissionNotes(row),
  });
}

/**
 * the ONE quiet line a
 * machine shows when the owner DECLINED one of its permission asks — "…are not read on this Mac (no Full
 * Disk Access)" — with no button and no ask. The TEXT is the server's (`permissionNotes` on the merged
 * owner-ask view's machine entries), so this phone-loaded file never carries the literal itself.
 * '' unless the hub's merged view names this machine with at least one note.
 */
function machinesCardPermissionNotes(row) {
  var inbox = (typeof globalThis === 'object' && globalThis) ? globalThis.CtmOwnerAsks : null;
  var merged = (inbox && typeof inbox.currentMerged === 'function') ? inbox.currentMerged() : null;
  var machines = (merged && Array.isArray(merged.machines)) ? merged.machines : [];
  var id = machinesVmText(row && row.instanceId) || machinesVmText(row && row.machineId);
  if (!id) return [];
  for (var i = 0; i < machines.length; i += 1) {
    var entry = machines[i];
    if (entry && machinesVmText(entry.machine) === id && Array.isArray(entry.permissionNotes)) return entry.permissionNotes;
  }
  return [];
}

function machinesCardAccessHtml(m, self, now, classes, acts, facts, opts) {
  var c = machinesCardClasses(classes);
  var esc = machinesVmEscape();
  var f = facts || {};
  var row = m || {};
  var block = machinesVmShared('machinesPageAccessBlockHtml');
  // the forward-retire and LAN-unreachable lines — notes directly under the dl.
  var retireLine = machinesVmShared('machineCardForwardRetireLineHtml');
  var lanLine = machinesVmShared('machineCardLanUnreachableLineHtml');
  // the standby's "Can take over the phone URL: yes|no (reason)" line —
  // its OWN module (public/js/phone-url-readiness-view.js), which picks the fact (this machine's
  // `selfHub` or a peer's `row.hub`) and gates itself to the assignment's standby.
  var urlLine = machinesVmShared('machinePhoneUrlCanTakeOverLineHtml');
  var lineOpts = { esc: esc, self: self === true, scope: machinesVmText(c.netScope) || undefined };
  var warnings = (retireLine ? retireLine(row, f, lineOpts) : '') + (lanLine ? lanLine(row, f, lineOpts) : '')
    + (urlLine ? urlLine(row, self === true, f, lineOpts) : '');
  var connection = machinesCardConnectionHtml(row, self, now, classes, acts, f);
  // access-methods: the two-mode choice + advanced rows, precomputed by the surface (public/js/access-methods-view.js); '' until loaded
  var methods = opts && typeof opts.accessMethodsHtml === 'string' ? opts.accessMethodsHtml : '';
  // The EMPTY
  // host this machine's own card carries for the Chrome row. public/js/machine-pool-hub-bridge.js's
  // `machineChromeDoorPaint` fills it from the page's render hook, so the card stays a pure string and
  // the row's one read rides the page's own cadence (no timer of its own). the id is A21 — A18 is
  // the self card's internet row now.
  // this machine's own open BROWSER asks no longer live here — they lead the card in the
  // "Waiting for you" region (machinesCardAsksRegionHtml, wired by the shell). An extra trailing
  // argument at a call site is simply ignored.
  if (self) return methods + connection + warnings + machinesCardPermissionGroupHtml(row, classes, opts) + '<div class="' + esc(c.note) + '" data-el="A21" data-chrome-row-host></div>';
  // the Permissions group — what that machine may do on this box. The phone fills the same
  // `[data-el="B23"]` node from public/m/app.js; its heading is styled in machine-access.css.
  return methods + connection + warnings + machinesCardPermissionGroupHtml(row, classes, opts) + '<div data-el="B23" class="' + esc(c.accessGroup) + '" data-access-group="permissions">'
    + (block ? block(m) : '') + '</div>';
}

/**
 * the "Waiting for you" region — this machine's pending BROWSER asks, directly under the
 * card header and above Details. The rows ride the VIEW MODEL's own card (`card.asks`, grouped by
 * `machinesFleetFacts` from the raw rows both pages already hold), so neither page threads them through
 * its own markup; the browser-ask test and the row builder are the SHARED module's
 * (`machine-pool-shared.js`), so a realm without them renders no region rather than a broken card.
 *
 * `opts.classes` is the CARD class table (its `asks` token names the wrapper); the row markup is the
 * Access block's own `hbb-*` structure, dressed by the surface's own access class table (`netScope`
 * is the surface discriminator the phone already sets to `'phone'`).
 */
function machinesCardAsksRegionHtml(machineId, rows, opts) {
  var o = opts || {};
  var c = machinesCardClasses(o.classes);
  var esc = machinesVmEscape();
  var isAsk = machinesVmShared('hubBridgeIsBrowserAsk');
  var rowHtml = machinesVmShared('machinePendingRowHtml');
  if (!isAsk || !rowHtml) return '';
  var list = (Array.isArray(rows) ? rows : []).filter(function (row) { return !!row && isAsk(row); });
  if (!list.length) return '';
  var phoneClasses = machinesVmSharedValue('MACHINE_ACCESS_CLASSES_PHONE');
  var rowOpts = (machinesVmText(c.netScope) === 'phone' && phoneClasses) ? { classes: phoneClasses } : {};
  var id = machinesVmText(machineId);
  return '<div class="' + esc(c.asks) + '" data-machine-asks-region="1"'
    + (id ? ' data-machine-id="' + esc(id) + '"' : '') + '>'
    + list.map(function (row) { return rowHtml(row, rowOpts); }).join('')
    + '</div>';
}

// ── "Sign in to <member> too": ONE helper, both surfaces ────────────────────────────
// Passkeys are pinned to an exact hostname (rpId = hostname), so a member can only be signed in from
// ITS OWN origin. The phone kept the only `/m/` hint; the desktop showed a bare button. This renders
// the row AND the `<origin>/m/` hint for both — the desktop navigates through its own global, the
// phone through its `data-machine-signin` hook. `origins` is the page's dial cache.
function machinesSignInRowHtml(machine, origins, opts) {
  var o = opts || {};
  var c = machinesCardClasses(o.classes);
  var esc = machinesVmEscape();
  var originOf = machinesVmShared('machinePoolSignInOrigin');
  var origin = originOf ? originOf(machine, origins) : '';
  if (!origin) return '';
  var name = machine ? machinesVmRowName(machine, origin) : origin; // the owner-facing name, never a key
  var act = machinesCardAct(o.acts, 'signInToo', { origin: origin });
  return '<button type="button" class="' + esc(c.signinRow) + '"'
    + ' title="' + esc('Opens ' + origin + '/m/ — a passkey is pinned to that hostname, so it signs in there') + '"'
    + act + '>'
    + esc('Sign in to ' + name + ' too') + '<span class="' + esc(c.signinHint) + '">' + esc(origin + '/m/') + '</span>'
    + '</button>';
}

/** The whole card: rows 1–3, then the sections in MACHINES_SECTION_ORDER. */
function machinesCardShellHtml(spec, sections) {
  var esc = machinesVmEscape();
  var c = machinesCardClasses(spec.classes);
  var acts = spec.acts;
  var card = spec.card || null;
  var el = machinesCardEls(!!spec.self);
  var store = machinesVmIsRecord(spec.store) ? spec.store : {};
  var body = sections || {};
  var role = body.role || '<div class="' + esc(c.hubHost) + '" data-el="' + (spec.self ? 'A16' : 'B24') + '"></div>';
  return '<article class="' + esc(c.card) + (spec.self ? ' ' + esc(c.self) : '') + '" data-machine-id="' + esc(spec.machineId) + '"'
    + ' data-health="' + esc(spec.health) + '" data-el="' + el.card + '">'
    + machinesCardHeadHtml(card, spec, el, spec.classes, acts) + machinesCardGlanceHtml(card, spec, el, spec.classes) + machinesCardActionsHtml(card, spec, el, spec.classes, acts)
    // the LAN-key identity alarm, directly under the actions — an unproven key is the
    // card's most urgent fact, and the ONE action it offers (Re-verify) is right beside it.
    + machinesCardLanKeyHtml(card, spec, spec.classes, acts)
    // a stale machine's quiet note and its Remove control, under the actions.
    + machinesCardStaleNoteHtml(card, spec, spec.classes, acts)
    // the asks lead the card — under the header, above Details. The rows ride the view
    // model's own card (`card.asks`), so both pages get them without threading markup of their own.
    // Empty (byte-identical to the older card) whenever this machine has no pending browser ask.
    + machinesCardAsksRegionHtml(spec.machineId, card && card.asks, { classes: spec.classes })
    // An ALWAYS-VISIBLE notes region
    // above the collapsed sections — this machine's own card shows its "Recent health notes" without the
    // owner expanding anything. `spec.notes` is pre-rendered HTML; absent it, the card is byte-identical.
    + (spec.notes || '')
    + machinesCardSectionHtml(spec.machineId, card, 'details', store, (body.details || '') + machinesCardReplicasHtml(card, spec.classes), spec.classes)
    + machinesCardSectionHtml(spec.machineId, card, 'agents', store, body.agents || '', spec.classes)
    + machinesCardSectionHtml(spec.machineId, card, 'access', store, body.access || '', spec.classes)
    + machinesCardSectionHtml(spec.machineId, card, 'role', store, role, spec.classes)
    + '</article>';
}
// ── the fleet TRUTH ──────────────────────────────────────────────────────────
// WHY these live in the card-builders file and not in machines-view-model.js: that file sits AT the
// 1,500-line cap (tools/file-size-lint.js rule b) and its export surface is a pinned contract
// (tests/machines-view-model.test.js), so neither its line budget nor its export list can grow — the
// same wall the card builders hit when they moved here. The view model calls every name below at
// CALL time through its own late-binding resolver (this module under Node, this script's global in a
// page), so a realm that never loads this file keeps the earlier wording: never a throw, only a less
// truthful sentence.
//
// Pure by construction, like the rest of this file: no DOM, no clock READS (every `now` is injected;
// `new Date(ms)` only FORMATS a stamp the caller passed), no fetch. Facts in, sentences/HTML out.

/** how long this computer may be unable to reach its coordinator before the bar says so. */
var MACHINES_VM_SELF_UPLINK_DOWN_MS = 600000;

/** The ONE id the fleet bar's dismissals are filed under (the shared store keys by id + content key). */
var MACHINES_VM_FLEET_DISMISS_ID = 'machines-fleet';

/**
 * This computer's own uplink, in whichever of the three shapes the page happens to carry:
 *   * `/api/machines`'s top-level `uplinkSelf` — `{armed, connected, downSince,
 *     coordinatorId, coordinatorName, lastCause}`;
 *   * the same block mirrored at `selfHub.uplinkSelf` — what the desktop page's `selfHub` (stored
 *     wholesale) and the frozen phone shell hand over;
 *   * `selfHub.uplink` — `{state, coordinatorId, coordinatorName, linked, openUrl}`, served
 *     ONLY while the uplink is armed, so its presence is itself the "armed" word.
 * Null when none of them is present (a computer that runs no uplink at all).
 */
function machinesFleetUplinkLike(facts) {
  var selfHub = machinesVmIsRecord(facts && facts.selfHub) ? facts.selfHub : null;
  var legacy = machinesVmIsRecord(selfHub && selfHub.uplink) ? selfHub.uplink : null;
  var modern = machinesVmIsRecord(facts && facts.uplinkSelf) ? facts.uplinkSelf
    : (machinesVmIsRecord(selfHub && selfHub.uplinkSelf) ? selfHub.uplinkSelf : null);
  if (!modern && !legacy) return null;
  return {
    armed: (modern && modern.armed === true) || !!legacy,
    // Connected is the link the coordinator holds (`linked`) or a live dialer row: either one
    // means this computer can reach out right now.
    connected: modern ? modern.connected === true : legacy.linked === true,
    coordinatorId: machinesVmText((modern && modern.coordinatorId) || (legacy && legacy.coordinatorId)),
    coordinatorName: machinesVmText((modern && modern.coordinatorName) || (legacy && legacy.coordinatorName)),
    downSince: machinesVmNum(modern && modern.downSince),
    cause: machinesVmText(modern && modern.lastCause),
    // the relay EDGE's own verdict, carried by `/api/machines`'s `uplinkSelf` only while the edge is
    // REFUSING new connections (lib/relay-edge-refusal.js). Absent on the legacy `selfHub.uplink`
    // shape, which has no proof verdicts behind it — `null` is the honest "nothing to say".
    relayEdge: machinesVmIsRecord(modern && modern.relayEdge) ? modern.relayEdge : null,
  };
}

/**
 * the state that fires when THIS computer is the one cut off — its uplink is ARMED (it
 * reaches the fleet only by dialling out) and NOT connected, for ten minutes or more. The owner is
 * told which side is broken instead of reading that every other machine is unreachable. Null in every
 * other case: an unarmed uplink is "not outbound-only", a connected one is fine, and a dial that
 * failed a moment ago is allowed to heal before it is announced.
 */
function machinesVmSelfUplinkDown(facts, now) {
  var up = machinesFleetUplinkLike(facts);
  if (!up || up.armed !== true || up.connected === true) return null;
  if (up.downSince <= 0) return null; // no stamp ⇒ no evidence of HOW LONG; never announce a guess
  if (machinesVmNum(now) - up.downSince < MACHINES_VM_SELF_UPLINK_DOWN_MS) return null;
  return {
    coordinatorId: up.coordinatorId,
    coordinatorName: up.coordinatorName || 'the coordinator',
    downSince: up.downSince,
    cause: up.cause,
    relayEdge: up.relayEdge,
  };
}

/**
 * the self row's reason line, said ONLY while the relay EDGE is refusing new connections: the
 * coordinator is very likely still up, so the owner must not go looking for a fault on it. Empty in
 * every other case — a bare "can't reach" is all the evidence there is.
 */
function machinesFleetSelfDownReason(down) {
  var edge = machinesVmIsRecord(down && down.relayEdge) ? down.relayEdge : null;
  if (!edge || edge.state !== 'refusing_new_connections') return '';
  return 'The relay is refusing new connections (data allowance used up or edge limit). '
    + down.coordinatorName + ' may still be running.';
}

/** The shared presenter's own "N ago" (view model reuse `machinesVmAgo`, never a second one). */
function machinesFleetAgo(at, now) {
  var fn = machinesVmShared('machineAgoText');
  return fn ? fn(at, now) : 'recently'; // expected: machine-pool-shared.js missing in a bare harness
}

/** An epoch-ms stamp in the BROWSER's own local time, falling back to "N ago" without Intl. */
function machinesFleetLocalTime(at, now) {
  var ms = machinesVmNum(at);
  if (ms <= 0) return '';
  try { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  catch (e) { return machinesFleetAgo(ms, now); } // expected: a realm without Intl/toLocaleTimeString — say how long ago instead
}

/**
 * the fleet bar's own state while this computer cannot reach its coordinator — the ONE
 * sentence names the coordinator and the moment in the owner's own clock, and says outright that the
 * other machines are not the story. No away-path advice rides here: this computer IS the away one.
 */
function machinesFleetSelfDown(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var now = machinesVmNum(a.now);
  var down = machinesVmSelfUplinkDown(a.facts, now);
  if (!down) return null;
  var when = machinesFleetLocalTime(down.downSince, now) || machinesFleetAgo(down.downSince, now);
  var sentence = "This computer can't reach " + down.coordinatorName + ' since ' + when
    + ' — other machines may be fine';
  // the cause is a server code (`dial_failed` / `no_dialer`) — never the raw token in visible
  // text, so it goes through the same plain-words map the rest of the bar reads.
  if (down.cause) sentence += ' (' + machinesErrorText(down.cause) + ')';
  return {
    state: 'FS-10',
    tone: 'warn',
    sentence: sentence,
    explain: machinesFleetSelfDownReason(down),
    action: null,
    // The dismiss key IS the outage: same coordinator, same moment ⇒ same key ⇒ stays hidden; a NEW
    // outage (a new downSince) or a new coordinator shows the bar again (its own rule).
    dismissKey: 'uplink:' + down.coordinatorId + ':' + down.downSince,
  };
}

/**
 * "Not reachable **from this computer**" — said only while THIS computer is the one cut off, so
 * the reader cannot mistake its own isolation for a fault on the machine the card describes.
 */
function machinesFleetCardSelfPrefix(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  return machinesVmSelfUplinkDown(a.facts, machinesVmNum(a.now)) ? ' from this computer' : '';
}

/**
 * the CPU/MEM/task numbers under a not-reachable card are the LAST sample this hub read, frozen
 * at `stats.checkedAt` — so the visible status line says how old they are. A row this hub never
 * sampled adds nothing (the "you have never read this box" case is the staleness rule's own line).
 */
function machinesFleetCardStatsSuffix(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var row = machinesVmIsRecord(a.row) ? a.row : null;
  var at = machinesVmNum(row && row.stats && row.stats.checkedAt);
  if (at <= 0) return '';
  return ' · stats as of ' + machinesFleetAgo(at, machinesVmNum(a.now));
}

/**
 * the away-path advice for a not-reachable machine, or null to keep the caller's own wording
 * (the view model's `machinesVmAwayFix`). Only 'no_away_path' is overridden, and only while this
 * computer is OUTBOUND-ONLY — its uplink is ARMED, so it holds no inbound listener by design
 * (lib/machine-access-status.js) and can never follow "set up an away path on this computer". The
 * replacement is FS-9's own sentence. Derived from `armed`, never from `linked`: a dial loop that is
 * running but has not connected yet is still the only way in.
 */
function machinesFleetAwayFix(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  if (machinesVmText(a.awayReason) !== 'no_away_path') return null;
  var up = machinesFleetUplinkLike(a.facts);
  if (!up || up.armed !== true) return null;
  return "you're away from your machines — open them through " + (up.coordinatorName || 'the coordinator');
}

/**
 * does this fleet issue count as a MACHINE? An enabled, shown, primary row. The two rows that are
 * not machines are the ones the registry itself names: a PLACEHOLDER (the reach/`enabled: 0` seed row
 * that no probe has ever replaced — lib/machine-registry/parts/01-probe-agent.js) and the prior-id GHOST
 * that sits beside a live row for the same box (labelRole 'old'/'twin', machines-card roles).
 * Deliberately NOT keyed on manifest fields (`hostname`/`build`/`hub`/`stats`): those live in
 * lib/machine-manifest-cache.js, which is per-process, so a hub restarted during an outage reads as
 * "never probed" for every row — and an unreachable box is exactly the row the count must not drop.
 */
function machinesFleetRowCounts(row) {
  var r = machinesVmIsRecord(row) ? row : null;
  if (!r) return false;
  // Both flags are matched EXPLICITLY, never through machinesVmNum: an absent flag must never read as
  // the switching-off value (`Number(undefined)` is NaN but `Number(null)` is 0, and a raw row may
  // carry either).
  if (r.hidden === 1 || r.hidden === true || r.hidden === '1') return false; // hidden rows are not issues
  if (r.enabled === 0 || r.enabled === false || r.enabled === '0') return false; // the placeholder seed
  var role = machinesVmText(r.labelRole);
  return role !== 'old' && role !== 'twin'; // the prior-id ghost beside a live row
}

/**
 * the sort rank the view model attaches to a ROW issue. 0 = a machine the owner should read
 * about; 0.5 = a placeholder that rides the list (so the bar still names the condition) but is never
 * counted in "+N more" and never leads the sentence. Rotations (1) and member problems (2) keep their
 * own ranks and are never counted as machines at all.
 */
function machinesFleetRowRank(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  return machinesFleetRowCounts(a.row) ? 0 : 0.5;
}

/**
 * the number behind "+N more" — the rank-0 ROW issues only. The caller subtracts the ONE it
 * already spells out. Hidden rows, `enabled: 0` seeds, duplicate 'old'/'twin' rows, unread
 * placeholders, rotations and member problems are all excluded from the number (several of them still
 * word the sentence itself).
 */
function machinesFleetMoreCount(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var issues = Array.isArray(a.issues) ? a.issues : [];
  var n = 0;
  for (var i = 0; i < issues.length; i += 1) {
    var issue = issues[i];
    if (issue && machinesVmText(issue.kind) === 'row' && machinesVmNum(issue.rank) === 0) n += 1;
  }
  return n;
}

/**
 * a stable key for an issue SET — the sorted issue ids folded to one FNV-1a digest.
 * Deterministic on purpose: the same set yields the same key on every render and every reload, and a
 * changed set (a machine fixed, a new one failing, a rotation expiring) yields a different one — which
 * is exactly the shared store's "content changed ⇒ show it again" rule. `v`-prefixed so the
 * token can never read as a bare sha to the scan.
 */
function machinesFleetIssueId(issue) {
  if (!issue) return '';
  var kind = machinesVmText(issue.kind);
  if (kind === 'row') return 'row:' + machinesVmText(issue.row && issue.row.instanceId);
  if (kind === 'member') return 'member:' + machinesVmText(issue.member && issue.member.instanceId) + ':' + machinesVmText(issue.code);
  return kind;
}

function machinesFleetIssuesKey(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var ids = (Array.isArray(a.issues) ? a.issues : []).map(machinesFleetIssueId).filter(Boolean).sort();
  var seed = ids.join('|');
  var hash = 2166136261;
  for (var i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return 'fleet-' + ids.length + '-v' + hash.toString(16);
}

/**
 * The ONE shared dismiss store, or null in a realm that never loaded it (then nothing is dismissed and no
 * × is drawn). BOTH reads are validated the same way: a half-loaded store (a partial global, an empty
 * module) must not produce a control whose click can never land.
 */
function machinesFleetDismissStore() {
  var root = typeof globalThis !== 'undefined' ? globalThis : null;
  var store = machinesCardDismiss || (root ? root.CtmNoticeDismiss : null);
  return store && typeof store.isDismissed === 'function' && typeof store.dismiss === 'function' ? store : null;
}

/** the bar renders NOTHING while its own issue set is the dismissed one. */
function machinesFleetBarHidden(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var fleet = machinesVmIsRecord(a.fleet) ? a.fleet : null;
  var key = machinesVmText(fleet && fleet.dismissKey);
  if (!key) return false;
  var store = machinesFleetDismissStore();
  if (!store) return false;
  try { return store.isDismissed(MACHINES_VM_FLEET_DISMISS_ID, key) === true; }
  catch (e) { return false; } // expected: a locked-down storage — an unreadable dismissal is "not dismissed"
}

/**
 * the × the bar appends when it carries a dismiss key. It rides the SAME delegated
 * `[data-fleet-action]` dispatcher every other bar control uses (machinesFleetMount), so neither page
 * file gains a listener; the class is the repository's ONE dismiss token (`ctm-notice-dismiss`,
 * public/js/core/notice-dismiss.js, styled by public/m/app.css and by the desktop injector in
 * public/js/core/desktop-notice-dismiss.js). The shared `CtmNoticeDismiss.closeButton` builds a DOM
 * node, which a string builder cannot use, so this renders its markup instead — same class, same id.
 */
function machinesFleetDismissHtml(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var fleet = machinesVmIsRecord(a.fleet) ? a.fleet : null;
  var key = machinesVmText(fleet && fleet.dismissKey);
  if (!key || !machinesFleetDismissStore()) return ''; // no store ⇒ no control that cannot work
  var esc = machinesVmEscape();
  return '<button type="button" class="ctm-notice-dismiss" data-notice-dismiss="' + MACHINES_VM_FLEET_DISMISS_ID + '"'
    + ' data-fleet-action="dismiss-fleet" data-fleet-dismiss="' + esc(key) + '" aria-label="Dismiss this notice" title="Dismiss">×</button>';
}

/**
 * the click behind that control — dismiss THIS issue set, and hand back true so the caller can
 * repaint. The key is read off the button's own markup, so the control and the next render can never
 * disagree about which set was dismissed.
 */
function machinesFleetDismiss(args) {
  var a = machinesVmIsRecord(args) ? args : {};
  var node = a.node || null;
  var key = machinesVmText(node && typeof node.getAttribute === 'function' ? node.getAttribute('data-fleet-dismiss') : '');
  var store = machinesFleetDismissStore();
  if (!key || !store) return false;
  try {
    store.dismiss(MACHINES_VM_FLEET_DISMISS_ID, key);
    return true;
  } catch (e) {
    return false; // expected: storage refused the write — the next render simply shows the bar again
  }
}

// The card builders' own surface, exactly the names machines-view-model.js used to carry: the browser
// global for the two classic-script pages, and the module's exports under Node.
var MACHINES_CARD_HTML = {
  machinesCardShellHtml: machinesCardShellHtml,
  machinesCardEls: machinesCardEls,
  machinesCardSectionHtml: machinesCardSectionHtml,
  machinesCardDetailsHtml: machinesCardDetailsHtml,
  machinesCardReplicasHtml: machinesCardReplicasHtml,
  machinesCardAgentsHtml: machinesCardAgentsHtml,
  machinesCardStaleNoteHtml: machinesCardStaleNoteHtml,
  machinesCardAccessHtml: machinesCardAccessHtml,
  machinesCardAsksRegionHtml: machinesCardAsksRegionHtml,
  machinesSignInRowHtml: machinesSignInRowHtml,
  // the one control + the step list, and the client flag mirror.
  machinesCardRelaySetupHtml: machinesCardRelaySetupHtml,
  machinesRelayHubSetupEnabled: machinesRelayHubSetupEnabled,
  MACHINES_CARD_ELS: MACHINES_CARD_ELS,
  MACHINES_CARD_CLASSES: MACHINES_CARD_CLASSES,
  MACHINES_CARD_CLASSES_PHONE: MACHINES_CARD_CLASSES_PHONE,
  MACHINES_CARD_ACTS: MACHINES_CARD_ACTS,
  // the fleet truth the view model calls at render time (it sits at its line cap, so
  // these live here — see the section comment above).
  machinesVmSelfUplinkDown: machinesVmSelfUplinkDown,
  machinesFleetSelfDown: machinesFleetSelfDown,
  machinesFleetCardSelfPrefix: machinesFleetCardSelfPrefix,
  machinesFleetCardStatsSuffix: machinesFleetCardStatsSuffix,
  machinesFleetAwayFix: machinesFleetAwayFix,
  machinesFleetRowRank: machinesFleetRowRank,
  machinesFleetMoreCount: machinesFleetMoreCount,
  machinesFleetIssuesKey: machinesFleetIssuesKey,
  machinesFleetBarHidden: machinesFleetBarHidden,
  machinesFleetDismissHtml: machinesFleetDismissHtml,
  machinesFleetDismiss: machinesFleetDismiss,
};

if (typeof module === 'object' && module.exports) module.exports = MACHINES_CARD_HTML;
