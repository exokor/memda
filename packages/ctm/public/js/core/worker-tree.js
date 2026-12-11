//@provides: groupWorkerRows, groupWorkerRowsWithContext, homeContextUnits, workerAggregateLabel, workerGroupLabel, WORKER_LEADLESS_KEY, WORKER_LEADLESS_TITLE, nativeSubagentRows, nativeSubagentStatus, nativeSubagentRowHtml, workerGroupExpanded, workerParentToggleHtml, splitFoldedKids, workerDoneFoldHtml, homeWorkerGroupExpanded, homeWorkerToggleHtml, homeNativeSubagentRowHtml, leadlessFinishedWorkerIds, homeLeadlessWorkersHtml, routedWorkerOffPickTitle, routedWorkerModelChipAttrs, workerClearRequestKey, isWorkerClearPending, beginWorkerClear, endWorkerClear, withWorkerClearGuard, workerClearDisplayLabel, workerClearFailureMessage, WORKER_CLEAR_FAILED, WORKER_CLEAR_DROPPED, NATIVE_CLEAR_FAILED, NATIVE_CLEAR_DROPPED
// One worker tree, two screens:
// Pure helpers shared by the desktop sidebar and the phone home list:
// the SAME grouping rule and the SAME aggregate label text, so the two screens cannot drift.
// No DOM, no module state. Dual browser/node: browser globals, plus module.exports for tests.

// The ONE collapsible group every leadless worker lands in, on both screens.
const WORKER_LEADLESS_KEY = '__leadless__';
const WORKER_LEADLESS_TITLE = 'Workers without a lead';

// The row indent is capped at 3 steps. Mirrors ACTIVE_TREE_MAX_INDENT_DEPTH
// (active-session-tree.js) rather than reading it, so this module stays dependency-free under node.
const WORKER_TREE_MAX_INDENT_DEPTH = 3;

// rows: [{ id, agentRole, parentId, terminal, failed }]; visibleIds: Set of ids that render as rows.
// A worker whose lead renders nests under it; every other worker (empty parent, or a parent
// that is not rendered) is leadless -- it is never an ordinary top-level row. Input order kept.
// A native subagent row (agentRole === 'native')
// nests under its visible lead; otherwise it is DROPPED -- never leadless, never plain.
function groupWorkerRows(rows, visibleIds) {
  const nestedByParent = new Map();
  const leadless = [];
  const plain = [];
  const visible = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  for (const row of rows || []) {
    const role = String((row && row.agentRole) || '').trim();
    if (role === 'native') {
      const nativeParentId = String((row && row.parentId) || '').trim();
      if (nativeParentId && visible.has(nativeParentId)) {
        if (!nestedByParent.has(nativeParentId)) nestedByParent.set(nativeParentId, []);
        nestedByParent.get(nativeParentId).push(row);
      }
      continue;
    }
    if (!row || role !== 'worker') { plain.push(row); continue; }
    const parentId = String(row.parentId || '').trim();
    if (parentId && visible.has(parentId)) {
      if (!nestedByParent.has(parentId)) nestedByParent.set(parentId, []);
      nestedByParent.get(parentId).push(row);
    } else {
      leadless.push(row);
    }
  }
  return { nestedByParent, leadless, plain };
}

// The SAME
// nesting rule as groupWorkerRows, plus a CONTEXT bucket. `drawnIds` is the set of card ids rendered in
// THIS list; `allIds` is every card id in the full (box + search filtered, NOT count/bucket filtered)
// list. A worker whose parent is drawn nests as before; a worker whose parent is in `allIds` but NOT
// drawn here (the lead lives in another section) lands in `contextByLead`, so the caller can draw the
// lead as a dimmed context row instead of promoting the worker to a bare top-level row. A worker whose
// parent is nowhere is `leadless`, exactly as groupWorkerRows answers. Native rows keep their rule:
// nested when their lead is drawn, DROPPED otherwise. Input order kept.
function groupWorkerRowsWithContext(rows, drawnIds, allIds) {
  const nestedByParent = new Map();
  const contextByLead = new Map();
  const leadless = [];
  const plain = [];
  const drawn = drawnIds instanceof Set ? drawnIds : new Set(drawnIds || []);
  const all = allIds instanceof Set ? allIds : new Set(allIds || []);
  const push = (map, key, row) => { if (!map.has(key)) map.set(key, []); map.get(key).push(row); };
  for (const row of rows || []) {
    const role = String((row && row.agentRole) || '').trim();
    if (role === 'native') {
      const nativeParentId = String((row && row.parentId) || '').trim();
      if (nativeParentId && drawn.has(nativeParentId)) push(nestedByParent, nativeParentId, row);
      continue;
    }
    if (!row || role !== 'worker') { plain.push(row); continue; }
    const parentId = String(row.parentId || '').trim();
    if (parentId && drawn.has(parentId)) push(nestedByParent, parentId, row);
    else if (parentId && all.has(parentId)) push(contextByLead, parentId, row);
    else leadless.push(row);
  }
  return { contextByLead, nestedByParent, leadless, plain };
}

// The top-level UNITS of one rendered session list, for the phone's Home/Agents
// sections and the flat count-filter section. `cards` is the list THIS section draws; `allCards` is the
// full box+search list. A worker card whose lead is drawn in this list is left out (its lead's own unit
// nests it, through nestedByParent); a worker whose lead is in `allCards` but not in this list is
// replaced by ONE context-lead unit `{ contextLead, contextRows }` -- the lead card plus the worker rows
// beneath it, in first-appearance order -- so no worker is ever a bare top-level row and its lead shows
// as context. A worker with no lead anywhere is dropped when `opts.dropLeadless` is true (the default
// view draws it in the "Workers without a lead" group), else kept as a plain row so a flat count
// section's card count still equals its rows. Non-worker cards pass through unchanged, in input order.
function homeContextUnits(cards, allCards, opts) {
  const options = opts || {};
  const list = Array.isArray(cards) ? cards : [];
  const full = Array.isArray(allCards) ? allCards : list;
  const rows = list.map((card) => ({
    id: card && card.id,
    card,
    agentRole: String((card && (card.agentRole || card.agent_role)) || '').trim(),
    parentId: String((card && (card.parentAgentSessionId || card.parent_agent_session_id)) || '').trim(),
  }));
  const grouped = groupWorkerRowsWithContext(rows, new Set(list.map((card) => card && card.id)), new Set(full.map((card) => card && card.id)));
  const byId = new Map();
  for (const card of full) if (card && card.id != null) byId.set(card.id, card);
  const nestedIds = new Set();
  for (const kids of grouped.nestedByParent.values()) for (const kid of kids) if (kid.agentRole !== 'native') nestedIds.add(kid.id);
  const leadlessIds = new Set(grouped.leadless.map((row) => row.id));
  const ownerByRow = new Map();
  for (const [leadId, kids] of grouped.contextByLead) for (const kid of kids) ownerByRow.set(kid.id, leadId);
  const units = new Map();
  const out = [];
  for (const row of rows) {
    if (!row) continue;
    if (nestedIds.has(row.id)) continue;
    if (leadlessIds.has(row.id)) { if (options.dropLeadless !== true) out.push(row.card); continue; }
    const leadId = ownerByRow.get(row.id);
    if (leadId === undefined) { out.push(row.card); continue; }
    if (!units.has(leadId)) { const unit = { contextLead: byId.get(leadId) || null, contextRows: [] }; units.set(leadId, unit); out.push(unit); }
    units.get(leadId).contextRows.push(row);
  }
  return out;
}

// `a working · b quiet · c idle · d done · e failed` (short); 'done' alone once every child is
// terminal and none failed. A NON-terminal kid whose row status chip is idle is counted as idle,
// never as working -- a worker that has finished its turn and is waiting on its lead is not "working".
// A native subagent item whose status is `quiet` is the same non-working, non-terminal
// bucket, but it keeps its OWN word -- a quiet native row is counted "quiet", a CTM worker's idle
// turn-ended row stays "idle" -- so the fold never claims a silent sub-agent is working.
function workerAggregateLabel(kids) {
  let working = 0, quiet = 0, idle = 0, done = 0, failed = 0;
  for (const k of kids) {
    if (!k.terminal) {
      if (k.idle) { if (k.agentRole === 'native') quiet++; else idle++; }
      else working++;
    } else if (k.failed) failed++;
    else done++;
  }
  if (!working && !quiet && !idle && !failed) return 'done'; // all terminal, none failed
  const parts = [];
  if (working) parts.push(`${working} working`);
  if (quiet) parts.push(`${quiet} quiet`);
  if (idle) parts.push(`${idle} idle`);
  if (done) parts.push(`${done} done`);
  if (failed) parts.push(`${failed} failed`);
  return parts.join(' · ');
}

// A group's kids split into the rows that stay visible (non-terminal, or terminal and
// failed -- "failures stay in sight") and the ones that fold at once behind the "N done" line
// (terminal and not failed). One rule for workers and native subagents, both screens.
function splitFoldedKids(kids) {
  const shown = [], folded = [];
  for (const kid of kids || []) ((kid && kid.terminal && !kid.failed) ? folded : shown).push(kid);
  return { shown, folded };
}

// The "N done" sub-toggle row a group shows once any non-failed kid is terminal. Collapsed by
// default; its open state lives under 'done:' + parentId in the SAME ui_worker_expanded_parents pref
// the group toggle uses (no new pref), toggled through the same plumbing (toggleWorkerGroup /
// _workerToggleKeydown in index.html). `folded` is splitFoldedKids' folded list; `expanded` the
// stored state; `h` carries escHtml/jsArg/depth exactly like workerParentToggleHtml.
function workerDoneFoldHtml(parentId, folded, expanded, h) {
  const helpers = h || {};
  const esc = typeof helpers.escHtml === 'function' ? helpers.escHtml : (value) => String(value == null ? '' : value);
  const jsArg = typeof helpers.jsArg === 'function' ? helpers.jsArg : (value) => String(value || '');
  const key = 'done:' + parentId;
  const depth = _indentDepth(helpers.depth, 0, 0);
  return `<div class="worker-toggle worker-done-fold" data-parent-id="${esc(key)}" data-depth="${esc(depth)}" role="button" tabindex="0" aria-expanded="${Boolean(expanded)}" onclick="toggleWorkerGroup('${jsArg(key)}', event)" onkeydown="_workerToggleKeydown(event, '${jsArg(key)}')"><span class="worker-toggle-arrow">${expanded ? '▾' : '▸'}</span><span class="worker-toggle-label">${esc((folded || []).length + ' done')}</span></div>`;
}

// `N worker(s) · <aggregate>` -- the toggle text on both screens. A native-only group reads
// `N subagent(s)`, a mixed group `N agent(s)`: the aggregate part is unchanged
// because a native row already carries terminal/failed.
function workerGroupLabel(kids) {
  const list = kids || [];
  const count = list.length;
  let nativeCount = 0;
  for (const k of list) if (k && k.agentRole === 'native') nativeCount++;
  let noun;
  if (nativeCount === 0) noun = `worker${count === 1 ? '' : 's'}`;
  else if (nativeCount === count) noun = `subagent${count === 1 ? '' : 's'}`;
  else noun = `agent${count === 1 ? '' : 's'}`;
  return `${count} ${noun} · ${workerAggregateLabel(list)}`;
}

// A row whose served model differs from the lead's applied routed delegate pick
// says so. A `fork` is a deliberate copy, never an off-pick helper, so it is never marked. One rule
// for the desktop sidebar row and the home row the phone draws (phone = desktop parity).
function _nativeOffPick(item, pick) {
  return !!(pick && pick.kind === 'routed' && item && item.model && item.model !== pick.model && item.kind !== 'fork');
}

// A ROUTED worker row
// whose served model is not the one the delegate pick named says so with the SAME amber chip and the
// same one plain sentence the native rows above use (parity: no new colour, no new CSS, and no
// jargon on screen -- never the words "champion" or "basis"). `decision` is the payload's compact
// `worker_route_decision` ({source, basis, reason, champion_model}); `leadMeta` is the LEAD session's
// `meta`, read for the applied pick exactly as the native rows read it. An older row (no decision, or
// no champion recorded and no readable pick) is not off-pick and renders byte-identically to today.
const ROUTED_BASIS_SENTENCES = Object.freeze({
  owner_words: 'you asked for it.',
  ruling: 'your program ruling.',
  champion_unservable: 'the pick could not run.',
});
const ROUTED_REASON_MAX = 120;

// The lead's applied routed delegate pick, from the same two meta fields the native rows read: the
// derived native frame's pick, else the lead's own launch-time pick (shape {kind:'routed', model}).
function _routedLeadPick(leadMeta) {
  const meta = leadMeta && typeof leadMeta === 'object' ? leadMeta : null;
  if (!meta) return null;
  const derived = meta.native_subagents && meta.native_subagents.pick;
  if (derived && derived.kind === 'routed' && derived.model) return derived;
  const pick = meta.subagent_pick;
  return pick && pick.kind === 'routed' && pick.model ? { kind: 'routed', model: String(pick.model) } : null;
}

// The model this routed row should have run on: the champion recorded at launch time, else the lead's
// applied pick. '' when neither is known -- then the row cannot be called off-pick.
function _routedExpectedModel(decision, leadMeta) {
  const champion = decision && typeof decision === 'object' ? decision.champion_model : null;
  if (typeof champion === 'string' && champion.trim()) return champion.trim();
  const pick = _routedLeadPick(leadMeta);
  return pick ? String(pick.model) : '';
}

// One plain sentence for an off-pick routed row, '' when the row is not off-pick. A fallback reason is
// clipped to 120 chars with an ellipsis; an empty one drops the reason clause entirely.
function routedWorkerOffPickTitle(decision, leadMeta, model) {
  const d = decision && typeof decision === 'object' ? decision : null;
  if (!d || String(d.source || '').trim().toLowerCase() !== 'override') return '';
  const served = String(model == null ? '' : model).trim();
  const expected = _routedExpectedModel(d, leadMeta);
  if (!served || !expected || served === expected) return '';
  const head = `Ran on ${served}, not your delegate pick ${expected}`;
  const basis = String(d.basis || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ROUTED_BASIS_SENTENCES, basis)) return `${head}: ${ROUTED_BASIS_SENTENCES[basis]}`;
  const reason = String(d.reason == null ? '' : d.reason);
  if (!reason) return `${head}.`;
  const clipped = reason.length > ROUTED_REASON_MAX ? `${reason.slice(0, ROUTED_REASON_MAX)}…` : reason;
  return `${head}. The lead chose it: "${clipped}"`;
}

// The model-chip ATTRIBUTES for one routed worker row: ` class="model-chip"` byte-identical to the
// plain chip today, or the amber off-pick class carrying the one plain sentence as BOTH the title and
// the aria-label. Every dynamic string is escaped with the caller's helper (this markup is not
// DOMPurify-sanitised).
function routedWorkerModelChipAttrs(decision, leadMeta, model, esc) {
  const escape = typeof esc === 'function' ? esc : (value) => (value == null ? '' : String(value));
  const title = routedWorkerOffPickTitle(decision, leadMeta, model);
  if (!title) return ' class="model-chip"';
  return ` class="model-chip model-chip--off-pick" title="${escape(title)}" aria-label="${escape(title)}"`;
}

// One native subagent item -> one row. [] unless the frame actually carries an items array.
// The frame's `pick` (the lead's applied routed delegate pick, or null) rides each
// row so rowHtml can say when the served model is not the pick.
// A row is terminal unless it is `running` or `quiet`; a Codex `unknown` row (an
// old server, or a Codex row CTM could not classify) stays NON-terminal too, so an unclassifiable row
// is never folded away as if it had ended. `idle` marks the non-working quiet bucket the aggregate
// label counts as "quiet", and `failed` feeds splitFoldedKids' "failures stay in sight".
function nativeSubagentRows(leadId, list) {
  if (!list || !Array.isArray(list.items)) return [];
  const pick = list.pick || null;
  const out = [];
  for (const item of list.items) {
    if (!item) continue;
    const status = String(item.status || '');
    out.push({
      id: 'native:' + leadId + ':' + item.key,
      agentRole: 'native',
      parentId: leadId,
      nativeOf: leadId,
      item,
      pick,
      terminal: status !== 'running' && status !== 'quiet' && status !== 'unknown',
      idle: status === 'quiet',
      failed: status === 'failed',
    });
  }
  return out;
}

// Native status -> the shape statusTagClasses() already consumes. Anything unrecognised reads
// as Unknown (and is non-terminal in nativeSubagentRows), never as Running.
// `quiet` is non-working but live, so it renders in the idle CHIP class; `stale`
// is an ended row that went silent past the stale bound, so it reads "Ended". `endReason` is only
// consulted for `stopped`, where a lead that ended the sub-agent reads "Ended" like `stale`.
function nativeSubagentStatus(status, endReason) {
  switch (String(status || '')) {
    case 'running': return { cls: 'running', text: 'Running' };
    case 'unknown': return { cls: 'idle', text: 'Unknown', unknown: true };
    case 'quiet': return { cls: 'idle', text: 'Quiet' };
    case 'idle': return { cls: 'idle', text: 'Idle' };
    case 'done': return { cls: 'exited', text: 'Done' };
    case 'stale': return { cls: 'exited', text: 'Ended' };
    case 'stopped': return { cls: 'exited', text: String(endReason || '') === 'lead_ended' ? 'Ended' : 'Stopped' };
    case 'interrupted': return { cls: 'exited', text: 'Interrupted' };
    case 'failed': return { cls: 'exited', text: 'Failed' };
    default: return { cls: 'idle', text: 'Unknown', unknown: true };
  }
}

// The per-row × that hides ONE native item BY KEY, for ANY status -- a live
// row included (a group cutoff cannot hide a single live row without hiding newer ones). The control
// carries the item's key and its last-activity stamp so the caller's confirm can name how long
// the row has been silent, and `data-native-live` only when the row is running. Every dynamic string
// is escaped with the caller's helper -- this markup is not DOMPurify-sanitised.
function _nativeHideAttrs(leadId, item, esc) {
  const key = (item && item.key) || '';
  const label = (item && (item.label || item.kind || item.id || item.key)) || '';
  const last = item ? Number(item.lastActivityMs) : NaN;
  return ` data-native-hide="${esc(leadId + '|' + key)}"${String((item && item.status) || '') === 'running' ? ' data-native-live="1"' : ''} data-native-last-activity-ms="${esc(Number.isFinite(last) ? last : 0)}" aria-label="${esc('Hide ' + label)}" title="${esc('Hide ' + label)}"`;
}

// The row depth an indent is derived from. `leadDepth` is the depth the LEAD's own unit
// carries (the renderer reads it back out of that unit's html); a native item's own `depth` is its
// spawn depth inside the lead (1 for a direct child, 2 for a grandchild). Capped at
// ACTIVE_TREE_MAX_INDENT_DEPTH so the grid cannot march off the panel.
function _indentDepth(leadDepth, itemDepth, fallback) {
  const lead = Number.isFinite(Number(leadDepth)) ? Math.max(0, Math.floor(Number(leadDepth))) : 0;
  const item = Number.isFinite(Number(itemDepth)) ? Math.max(0, Math.floor(Number(itemDepth))) : fallback;
  return Math.min(lead + item, WORKER_TREE_MAX_INDENT_DEPTH);
}

// Compact native-subagent row markup. Native children open their read-only transcript, never the
// lead session. Every dynamic string is escHtml'd -- this markup is not DOMPurify-sanitised.
function nativeSubagentRowHtml(row, h) {
  const helpers = h || {};
  const esc = typeof helpers.escHtml === 'function' ? helpers.escHtml : (v) => (v == null ? '' : String(v));
  const item = (row && row.item) || {};
  const leadId = (row && (row.nativeOf || row.parentId)) || '';
  const st = nativeSubagentStatus(item.status, item.endReason);
  const provider = item.provider || '';
  const label = item.label || item.kind || item.id || item.key || '';
  const title = [label, item.kind, item.model, st.text].filter(v => v !== '' && v != null).join(' · ');
  const active = typeof helpers.isNativeActive === 'function' && helpers.isNativeActive(leadId, item.key) === true;
  const activeClass = active ? ' active' : '';
  const currentAttr = active ? ' aria-current="true"' : '';
  const pick = (row && row.pick) || null;
  const offPick = _nativeOffPick(item, pick);
  const offPickAttr = offPick ? ' data-native-off-pick="1"' : '';
  const modelChipHtml = item.model
    ? `<span class="model-chip${offPick ? ' model-chip--off-pick' : ''}"${offPick ? ` title="${esc(`Ran on ${item.model}, not your delegate pick ${pick.model}`)}"` : ''}>${esc(item.model)}</span>`
    : '';
  const icon = provider && typeof helpers.providerIconSvg === 'function' ? helpers.providerIconSvg(provider, 14) : '';
  const statusCls = typeof helpers.statusTagClasses === 'function' ? helpers.statusTagClasses(st) : 'status-tag ' + st.cls;
  // The native row sits on the same grid -- its depth is the lead's depth plus its own
  // spawn depth, and its glyph lives in the shared 24px icon column (a native row has no pin button).
  // The × hides THIS row by key (see _nativeHideAttrs); a `<button>` so the row's
  // own keyboard activation skips it, and it carries the shared `.close-btn` reveal.
  const depth = _indentDepth(helpers.leadDepth, item.depth, 1);
  return `<div class="session-item worker nested native${activeClass}" role="button" tabindex="0"${currentAttr} data-native-review-lead="${esc(leadId)}" data-native-review-key="${esc(item.key)}" data-native-key="${esc(item.key)}" data-native-label="${esc(label)}" data-native-kind="${esc(item.kind || '')}" data-native-model="${esc(item.model || '')}" data-native-status="${esc(item.status || '')}" data-depth="${esc(depth)}" aria-level="${depth + 1}" data-agent="${esc(provider)}" data-status-bucket="${esc(st.cls)}"${offPickAttr} title="${esc(title)}">
      <span class="dot"></span>
      <span class="session-icon-slot">${icon}</span>
      <span class="label">${esc(label)}</span>
      ${modelChipHtml}
      <span class="${statusCls}">${esc(st.text)}</span>
      <button class="close-btn native-hide" type="button"${_nativeHideAttrs(leadId, item, esc)}>&times;</button>
    </div>`;
}

function workerGroupExpanded(expandedParents, parentId, kids) {
  const explicit = expandedParents && expandedParents[parentId];
  return typeof explicit === 'boolean' ? explicit : (kids || []).some((kid) => !kid.terminal);
}

// The group Clear counts and gates on exactly what a clear HIDES -- a
// terminal row (workers/retire hides the lead's terminal rows; hideTerminalWorkersOfLead skips a row
// with no terminal_at), plus a NATIVE row that is idle (quiet: non-terminal but non-working, and the
// native sidecar's group cutoff hides every non-running native row). An idle CTM worker is never
// counted or gated on: the server refuses it (retire `reason: 'live'`), so including it would make the
// label lie.
function workerClearableKids(kids) {
  return (kids || []).filter((kid) => kid && (kid.terminal === true || (kid.agentRole === 'native' && kid.idle === true)));
}

// The pinned `Clear N finished` copy is kept while every clearable kid really is terminal; a quiet
// native row is not finished, so the count stands alone for a mixed set.
function workerClearLabel(clearable) {
  return `Clear ${clearable.length}${clearable.every((kid) => kid.terminal) ? ' finished' : ''}`;
}

// ---------------------------------------------------------------------------------------------
// "Clear finished" client state: one request per click, plain-words failures.
//
// One click makes at most ONE in-flight request per key -- the lead id, or the sorted ids for the
// {ids} form -- so a repeat click while one is pending sends nothing. The key is also the toast key,
// so a repeat within the toast's lifetime folds into the one node (public/js/core/02-toast.js).
//
// The fixed plain-words fallbacks are shown ONLY when the server's refusal body carries no non-empty
// `message`; a status code never reaches a toast. `message` wins when present, so the desktop and the
// phone read the same sentence the hub wrote.
// ---------------------------------------------------------------------------------------------
const WORKER_CLEAR_FAILED = 'Could not clear finished workers. Nothing was cleared — try again.';
const WORKER_CLEAR_DROPPED = 'Could not clear finished workers: the connection to CTM dropped. Try again.';
const NATIVE_CLEAR_FAILED = 'Could not clear subagents. Nothing was cleared — try again.';
const NATIVE_CLEAR_DROPPED = 'Could not clear subagents: the connection to CTM dropped. Try again.';

// The in-flight keys. Module state, so a re-render during a request still shows "Clearing…" and a
// second click on the same key is refused without a request.
const _workerClearInFlight = new Set();

// The key a clear is guarded and toasted by: the lead id, or the sorted ids joined for the {ids}
// form. '' when the body names nothing (no guard, no fold).
function workerClearRequestKey(body) {
  const raw = body && typeof body === 'object' ? body : {};
  if (typeof raw.lead === 'string' && raw.lead.trim()) return raw.lead.trim();
  if (Array.isArray(raw.ids)) {
    const ids = raw.ids.map((id) => String(id == null ? '' : id).trim()).filter(Boolean).sort();
    if (ids.length) return ids.join(',');
  }
  return '';
}

function isWorkerClearPending(key) {
  return Boolean(key) && _workerClearInFlight.has(String(key));
}

/** Claim `key`. Returns false when a request for it is already in flight (the caller MUST send nothing). */
function beginWorkerClear(key) {
  const k = String(key == null ? '' : key);
  if (!k) return true;
  if (_workerClearInFlight.has(k)) return false;
  _workerClearInFlight.add(k);
  return true;
}

function endWorkerClear(key) {
  const k = String(key == null ? '' : key);
  if (k) _workerClearInFlight.delete(k);
}

/** Run `fn` only when no request for `key` is pending; the claim is always released afterwards. */
async function withWorkerClearGuard(key, fn) {
  if (!beginWorkerClear(key)) return { pending: true, result: undefined };
  try { return { pending: false, result: await fn() }; } finally { endWorkerClear(key); }
}

/** The visible label: "Clearing…" while a request for this clear is pending, otherwise the count. */
function workerClearDisplayLabel(label, pending) {
  return pending ? 'Clearing…' : label;
}

/**
 * The one sentence a failed clear shows: the server's non-empty `message`, else `fallback`. The
 * body is the parsed refusal (or null); a non-string/blank `message` never wins. Never a status code.
 */
function workerClearFailureMessage(body, fallback) {
  const message = body && typeof body.message === 'string' ? body.message.trim() : '';
  return message || fallback;
}

function workerParentToggleHtml(parentId, kids, title, expanded, h) {
  const helpers = h || {};
  const esc = typeof helpers.escHtml === 'function' ? helpers.escHtml : (value) => String(value == null ? '' : value);
  const jsArg = typeof helpers.jsArg === 'function' ? helpers.jsArg : (value) => String(value || '');
  const groupLabel = typeof helpers.workerGroupLabel === 'function' ? helpers.workerGroupLabel : workerGroupLabel;
  const list = kids || [];
  const clearable = workerClearableKids(list);
  // The pending state is read from the module store, so a re-render during the request keeps
  // "Clearing…" without any timer. `data-clear-label` lets the click handler restore the count.
  const clearPending = isWorkerClearPending(parentId);
  const clearLabel = workerClearLabel(clearable);
  const clearHtml = clearable.length
    ? `<button class="worker-clear${clearPending ? ' is-clearing' : ''}" type="button" data-worker-clear="${esc(parentId)}" data-clear-label="${esc(clearLabel)}"${clearPending ? ' aria-busy="true"' : ''} title="Retire the finished workers of this lead" onclick="event.stopPropagation(); clearFinishedWorkers('${jsArg(parentId)}')">${esc(workerClearDisplayLabel(clearLabel, clearPending))}</button>`
    : '';
  // The toggle is a row too -- `h.depth` is the depth its CHILD rows sit at, so the
  // toggle (and therefore its label) lines up with them on the one grid.
  const depth = _indentDepth(helpers.depth, 0, 0);
  return `<div class="worker-toggle${list.some((kid) => kid.failed) ? ' has-failed' : ''}" data-parent-id="${esc(parentId)}" data-depth="${esc(depth)}" role="button" tabindex="0" aria-expanded="${Boolean(expanded)}" onclick="toggleWorkerGroup('${jsArg(parentId)}', event)" onkeydown="_workerToggleKeydown(event, '${jsArg(parentId)}')"><span class="worker-toggle-arrow">${expanded ? '▾' : '▸'}</span><span class="worker-toggle-label">${esc((title ? title + ' · ' : '') + groupLabel(list))}</span>${clearHtml}</div>`;
}

function homeWorkerGroupExpanded(expandedState, key, kids) {
  const explicit = expandedState && expandedState[key];
  return typeof explicit === 'boolean' ? explicit : (kids || []).some((kid) => !kid.terminal);
}

function homeWorkerToggleHtml(key, kids, title, expanded, h) {
  const helpers = h || {};
  const esc = typeof helpers.esc === 'function' ? helpers.esc : (value) => String(value == null ? '' : value);
  const groupLabel = typeof helpers.workerGroupLabel === 'function' ? helpers.workerGroupLabel : workerGroupLabel;
  const leadlessKey = helpers.leadlessKey || WORKER_LEADLESS_KEY;
  const list = kids || [];
  const label = (title ? `${title} · ` : '') + groupLabel(list);
  const toggle = `<button class="home-worker-toggle${list.some((kid) => kid.failed) ? ' has-failed' : ''}" type="button" data-home-worker-toggle="${esc(key)}" aria-expanded="${expanded ? 'true' : 'false'}"><span class="home-inactive-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span><span class="home-worker-toggle-label">${esc(label)}</span></button>`;
  // The same rule as the desktop toggle -- exactly the kids a clear hides
  // (terminal, or a quiet native row); never an idle CTM worker. The phone's group clear posts the
  // lead to workers/retire AND the lead's native cutoff, so both halves of the count are honoured.
  const clearable = workerClearableKids(list);
  if (!clearable.length) return toggle;
  const clearLabel = workerClearLabel(clearable);
  // The accessible name keeps the pinned `Clear N finished workers` form for an all-terminal set; for a
  // set that includes a quiet native row it mirrors the visible label, which is the only copy that is
  // true of both halves.
  const clearAria = clearable.every((kid) => kid.terminal) ? clearLabel + ' workers' : clearLabel;
  const target = key === leadlessKey
    ? `data-retire-ids="${esc(clearable.map((kid) => kid.id).join(','))}"`
    : `data-retire-lead="${esc(key)}"`;
  return `<div class="home-worker-head">${toggle}<button class="home-worker-clear row-action compact" type="button" ${target} aria-label="${esc(clearAria)}">${esc(clearLabel)}</button></div>`;
}

function homeNativeSubagentRowHtml(kid, h) {
  const helpers = h || {};
  const esc = typeof helpers.esc === 'function' ? helpers.esc : (value) => String(value == null ? '' : value);
  const modelDisplayLabel = typeof helpers.modelDisplayLabel === 'function' ? helpers.modelDisplayLabel : (value) => value;
  const item = (kid && kid.item) || {};
  const status = nativeSubagentStatus(item.status, item.endReason);
  const leadId = (kid && (kid.nativeOf || kid.parentId)) || '';
  const meta = [item.provider === 'codex' ? 'Codex' : item.provider === 'claude' ? 'Claude' : '', item.kind].filter(Boolean).join(' · ');
  const model = item.model ? modelDisplayLabel(item.model) : '';
  const pick = (kid && kid.pick) || null;
  const offPick = _nativeOffPick(item, pick);
  const chipAttrs = offPick ? ` class="model-chip model-chip--off-pick" title="${esc(`Ran on ${item.model}, not your delegate pick ${pick.model}`)}"` : ' class="model-chip"';
  return `
      <article class="session-row home-row native-subagent-row" role="button" tabindex="0" data-native-review-lead="${esc(leadId)}" data-native-review-key="${esc(item.key)}" data-native-key="${esc(item.key)}" data-native-label="${esc(item.label || item.kind || item.id || 'Subagent')}" data-native-kind="${esc(item.kind || '')}" data-native-model="${esc(item.model || '')}" data-native-status="${esc(item.status || '')}" data-agent="${esc(item.provider || '')}" data-depth="${esc(item.depth)}"${offPick ? ' data-native-off-pick="1"' : ''}>
        <span class="rail ${status.cls === 'running' ? 'running' : 'exited'}"></span>
        <span class="session-main">
          <span class="session-title-line">
            <span class="session-title">${esc(item.label || item.kind || item.id || 'Subagent')}</span>
            ${model ? `<span${chipAttrs}>${esc(model)}</span>` : ''}
            <span class="state-chip">${esc(status.text)}</span>
          </span>
          <span class="session-meta"><span class="session-meta-text">${esc(meta)}</span></span>
        </span>
        <button class="row-action compact native-hide" type="button"${_nativeHideAttrs(leadId, item, esc)}>&times;</button>
      </article>`;
}

function leadlessFinishedWorkerIds(sessions, isWorkerSession) {
  const ids = [];
  if (!sessions || typeof sessions[Symbol.iterator] !== 'function' || typeof isWorkerSession !== 'function') return ids;
  for (const [id, session] of sessions) {
    if (!isWorkerSession(session) || session.meta?.workerTerminal !== true) continue;
    const parentId = String(session.meta?.parentAgentSessionId || session.meta?.parent_agent_session_id || '').trim();
    if (!parentId || !sessions.has(parentId)) ids.push(id);
  }
  return ids;
}

function homeLeadlessWorkersHtml(view, renderWorkerRows, leadlessKey, leadlessTitle) {
  const kids = view?.workerPlan?.leadless || [];
  if (!kids.length || typeof renderWorkerRows !== 'function') return '';
  return `<section class="section-block home-workers-leadless" data-home-section="workers-leadless">${renderWorkerRows(leadlessKey, kids, { title: leadlessTitle, searchTokens: view.tokens })}</section>`;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    groupWorkerRows, groupWorkerRowsWithContext, homeContextUnits,
    workerAggregateLabel, workerGroupLabel, WORKER_LEADLESS_KEY, WORKER_LEADLESS_TITLE,
    nativeSubagentRows, nativeSubagentStatus, nativeSubagentRowHtml, workerGroupExpanded, workerParentToggleHtml,
    splitFoldedKids, workerDoneFoldHtml,
    homeWorkerGroupExpanded, homeWorkerToggleHtml, homeNativeSubagentRowHtml, leadlessFinishedWorkerIds, homeLeadlessWorkersHtml,
    routedWorkerOffPickTitle, routedWorkerModelChipAttrs,
    workerClearRequestKey, isWorkerClearPending, beginWorkerClear, endWorkerClear, withWorkerClearGuard,
    workerClearDisplayLabel, workerClearFailureMessage,
    WORKER_CLEAR_FAILED, WORKER_CLEAR_DROPPED, NATIVE_CLEAR_FAILED, NATIVE_CLEAR_DROPPED,
  };
}
