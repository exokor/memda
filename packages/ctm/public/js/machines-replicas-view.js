// public/js/machines-replicas-view.js — the box-DB copy half of public/js/machines-view-model.js,
// moved out. Same house pattern as
// public/js/machines-switch-view.js: a flat classic script, no UMD wrapper, no DOM, no clock, no
// fetch — pure facts in, the rows a card renders out.
//
// WHAT MOVED (verbatim from the view model's own block): the `/api/pool/replicas` join
// (`machinesVmReplicaRows` + `machinesVmReplicasFor`) and the Pacific formatter the copy line
// prints. The view model's own stale note still reads that formatter at CALL time, exactly like its
// other moved helpers (the switch half, the pending trio), so nothing here is a second copy.
//
// LOAD ORDER (both pages, and this file's own Node require): machines-view-model.js FIRST, then
// machines-switch-view.js, then this file, then machines-card-html.js. So in a browser every name
// below is a global from a script just before this one, and in Node they are bound from the view
// model's module right here. `var` (never a function declaration for a moved name) is deliberate: a
// top-level `var` whose name the page already carries is a no-op, so the view model's own globals
// survive this script exactly as machines-card-html.js leaves them.
//
// The surface object at the bottom is what a Node `require` sees; the view model merges it back into
// its own exports, and the two classic-script pages get the same names as THIS file's globals.

// Node only: the view model's own helpers this block calls. Literal relative requires only (the public
// runtime closure guard refuses a nonliteral loader).
var machinesReplicasViewVm = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machinesReplicasViewVm = require('./machines-view-model.js'); } catch (e) { machinesReplicasViewVm = null; /* expected: a bare harness without the view model — callers degrade, never throw */ }
}
if (machinesReplicasViewVm) {
  var machinesVmIsRecord = machinesReplicasViewVm.machinesVmIsRecord;
  var machinesVmText = machinesReplicasViewVm.machinesVmText;
}

// ── the ONE Pacific formatter, moved here verbatim ────────────────────────────────────────
/** an epoch-ms as "Nov 26, 3:38 AM PT" (America/Los_Angeles); '' for a non-finite input. */
function machinesVmPacificTime(epochMs) {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  try {
    var parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(new Date(epochMs));
    var pick = function (t) { for (var i = 0; i < parts.length; i += 1) if (parts[i].type === t) return parts[i].value; return ''; };
    var mo = pick('month'), d = pick('day'), h = pick('hour'), mi = pick('minute');
    return mo && d && h && mi ? mo + ' ' + d + ', ' + h + ':' + mi + ' ' + pick('dayPeriod') + ' PT' : '';
  } catch (error) { return ''; /* HANDLE: an engine without Intl renders no time rather than throwing */ }
}

// ── the `/api/pool/replicas` join ───────────────────────────────────────────────────────────────
/** The `/api/pool/replicas` rows the page read — the bare array, or the `{ replicas: [...] }` body. */
function machinesVmReplicaRows(facts) {
  var raw = facts && facts.replicas;
  if (Array.isArray(raw)) return raw;
  if (machinesVmIsRecord(raw) && Array.isArray(raw.replicas)) return raw.replicas;
  return [];
}

/**
 * The box-DB copy rows for ONE
 * card. A card carries no `box_uuid` (the /api/machines row and the /api/machine-self payload carry
 * only an instanceId + label), so the join key is the box DISPLAY NAME — `/api/pool/replicas` resolves
 * `box_name` through `pool_box_ids` → `machines.display_name`, the same name the card shows. A card
 * that ever carries a `box_uuid` joins on that instead. Empty ⇒ the card renders no copy block.
 */
function machinesVmReplicasFor(input) {
  var i = machinesVmIsRecord(input) ? input : {};
  var rows = machinesVmReplicaRows(i.facts);
  if (!rows.length) return [];
  var card = machinesVmIsRecord(i.card) ? i.card : null;
  var boxUuid = machinesVmText(card && card.box_uuid);
  var name = machinesVmText(card && card.name);
  return rows.filter(function (r) {
    if (!machinesVmIsRecord(r)) return false;
    if (boxUuid) return machinesVmText(r.box_uuid) === boxUuid;
    return name !== '' && machinesVmText(r.box_name) === name;
  });
}

/**
 * The view model's ONE hook: hand each card its own box-DB copy rows, in place. The view model
 * calls this at CALL time through `machinesSwitchCall` (module under Node, this script's global in a
 * page), so a realm without this file simply carries no `replicas` on its cards.
 */
function machinesVmAttachReplicas(input) {
  var i = machinesVmIsRecord(input) ? input : {};
  var cards = Array.isArray(i.cards) ? i.cards : [];
  cards.forEach(function (card) {
    if (machinesVmIsRecord(card)) card.replicas = machinesVmReplicasFor({ facts: i.facts, card: card });
  });
  return cards;
}

// The replicas half's own surface: the moved formatter the view model's stale note and the card's copy
// line both read, and the two join entry points (the view model's own hook + the card builders' test
// seam). A Node `require` sees this object; the view model merges it into its own exports below.
var MACHINES_REPLICAS_VIEW = {
  machinesVmPacificTime: machinesVmPacificTime,
  machinesVmReplicasFor: machinesVmReplicasFor,
  machinesVmAttachReplicas: machinesVmAttachReplicas,
};

if (typeof module === 'object' && module.exports) {
  module.exports = MACHINES_REPLICAS_VIEW;
} else if (typeof MACHINES_VIEW_MODEL === 'object' && MACHINES_VIEW_MODEL) {
  // A classic-script page (or a vm realm): the view model's own surface object takes these names,
  // exactly as the Node merge in machines-view-model.js does — one object, one set of names, both realms.
  Object.assign(MACHINES_VIEW_MODEL, MACHINES_REPLICAS_VIEW);
}
