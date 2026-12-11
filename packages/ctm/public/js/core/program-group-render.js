//@provides: programRowLabel, relabelProgramRowHtml, PROGRAM_ROW_TITLE_CLASSES, recentProgramModel, recentProgramRowsHtml, phoneProgramModel, phoneProgramRowsHtml, laneQuestionChip, laneApprovalChip, laneChips, laneChipsHtml
// Adds the spend derivations
// (`spendTextOf`/`programSpendText`/`laneSpendText`/`spendHtml`/`SPEND_WINDOW_TEXT`) to the exports
// WITHOUT adding them to the @provides line above — the same treatment LANE_CHIP_TEXT already gets,
// because nothing in the browser calls them yet (see `spendHtml`'s own note: the client fetches no
// board). tests/program-groups.test.js pins that @provides line by its exact bytes, so a caller that
// starts rendering spend from index.html should extend the line and that assertion TOGETHER.
// The markup half of
// program grouping on the two screens that still render program groups -- the desktop Recent sessions
// list and the phone home. The desktop Active sessions list no longer runs through this module: its
// rows are built by `public/js/core/active-session-tree.js`
//
// It owns NO grouping rule -- `public/js/core/program-groups.js` answers "which program, EM, lanes and
// workers", and `public/js/core/worker-tree.js` answers "which worker nests under which lead". This
// module only turns those answers into the rows the screens already render, so
// renderSessionList / public/m/app.js do not have to grow.
//
// NO COST TEXT is SUPERSEDED for this one field — "spend is VISIBLE":
// the program header and each lane row may now carry `$X in 24h`, from the server board's own `spend`
// block, plus a muted `stale` mark when that block says its reading is old. Nothing else here changed:
// the fuel gauge is still the label (the EM session's title), and no token count or model name
// is added.
//
// The spend text comes from the SAME `spend` value the board publishes (`{window, as_of, program_usd,
// lanes:[{ticket_id, slug, usd_24h, …}], daily_usd, stale}` — lib/program/board.js), reached through
// `_spendOf` on any of the client's row shapes, and it is rendered ONLY where that value already
// arrives: this module never fetches the board (see `spendHtml`).
//
// No DOM, no module state, no HTML escaping of its own: the caller passes `escHtml`/`esc`, exactly
// like worker-tree.js does. Dual browser/node: browser globals, plus module.exports for tests.
//
// Adds the LANE CHIP text derivations at the foot of this file (`laneQuestionChip`,
// `laneApprovalChip`, `laneChips`, `laneChipsHtml`) — pure text over a lane's program payload, so the
// Active-sessions lane row, the Recent list and the phone all read the same five strings.
//
// Adds the Recent list's
// USER-GROUP layer: `recentGroupModel` (the rule is user-groups.js's) and the `<details class=
// "recent-group">` block `recentProgramRowsHtml` draws for it — the head (name, pin, Ungroup), the
// members in `position` order, the same `group_expanded` pref the Active list persists, the hoist of
// a pinned group, and a program member keeping its program block inside its group. A payload with
// no group stamp renders exactly the bytes it did before (the byte-identity guard).
//
// Adds the SAME layer to the phone
// (`phoneProgramRowsHtml`): the group rule runs FIRST (the order -- user group, then program, then
// service, which the phone's per-bucket callers run one bucket at a time), a pinned group is hoisted
// above the program block, and every group is drawn as `<details class="phone-group">` with the
// same head contents as the desktop (name, rollup chip, pin) and the phone's own "⋯" control, whose
// handlers live in public/m/session-groups.js. The members render through the program layer unchanged,
// so a card looks the same inside and outside a group. The five helpers it needs from user-groups.js
// (`rowGroupStamp`, `groupRollupCounts`, `groupChipText`, `groupRollupBucket`, `userGroupExpanded`) are
// resolved through the same dual-runtime lookup as the rest of the rule.

function _groupByProgram() {
  if (typeof groupByProgram === 'function') return groupByProgram;
  if (typeof require === 'function') {
    try { return require('./program-groups.js').groupByProgram; } catch { return null; }
  }
  return null;
}

// The rule itself
// (`programLaneCounts`, `programRowDisplayStatus`) lives in program-groups.js. Resolve it the
// dual-runtime way -- the browser's globals, else the sibling module -- exactly like `_groupByProgram`.
function _resolveProgramGroups() {
  if (typeof programLaneCounts === 'function' && typeof programRowDisplayStatus === 'function') {
    return {
      programLaneCounts, programRowDisplayStatus,
      // The same module's attention rule.
      // Read by name from the classic-script global scope; absent on a page that loaded an older copy,
      // in which case the head falls back to the derived rollup (see _phoneProgramStatusHtml).
      memberAttention: typeof memberAttention === 'function' ? memberAttention : null,
      programAttentionRollup: typeof programAttentionRollup === 'function' ? programAttentionRollup : null,
      lanePill: typeof lanePill === 'function' ? lanePill : null,
    };
  }
  if (typeof require === 'function') {
    try {
      const mod = require('./program-groups.js');
      return mod && typeof mod.programRowDisplayStatus === 'function' ? mod : null;
    } catch { return null; }
  }
  return null;
}

function _esc(h) {
  const helper = h && (h.escHtml || h.esc);
  if (typeof helper === 'function') return helper;
  return (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── The SPEND text ─────────────
//
// The board's `spend` block, as the two strings a program header or a lane row carries: `$X in 24h`,
// and a muted `stale` mark when the block says its reading is old. Both are PURE derivations over a
// value the caller already holds -- no fetch, no state.
//
// WHERE THE BOARD DATA COMES FROM. The client does NOT fetch `/api/programs/:id/board` anywhere today
// (grep the client tree: nothing reads it), and lib/program/payload-program.js -- the sessions payload
// the sidebar actually groups -- carries `{id, label, role, ticketId, lane, question, approval}` and no
// spend. So a value reaches `spendHtml` only when a caller hands one in (a board read, or a payload
// that grows a `spend` field). Until then every renderer below returns exactly the bytes it did before:
// no `$` appears in the sidebar, which is the rule "render only where board data already arrives".

// The board's own window string (lib/program/board.js#spendBlockFor) — the disclaimer is part of the
// figure, so a reader can never mistake a 24 h number for a lifetime one.
const SPEND_WINDOW_TEXT = '24h';

/** The payload value behind any of the client's row shapes, or the value itself. Never throws. */
function _spendValueOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.spend && typeof value.spend === 'object' && !Array.isArray(value.spend)) return value.spend;
  return null;
}

/**
 * The USD figure inside a `spend` block, in EITHER of the two shapes that carry one: the program's
 * `program_usd` (lib/program/board.js) or a lane row's `usd_24h` (`spend.lanes[]`, or the lane's own
 * `{usd_24h, calls_24h, mean_ctx_k, peak_ctx_k}`). `null` when the block has no number yet — a failed
 * read is `program_usd: null` and must render as NO number, never as `$0.00`.
 */
function _spendUsdOf(spend) {
  if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return null;
  const raw = spend.program_usd !== undefined ? spend.program_usd : spend.usd_24h;
  if (raw === null || raw === undefined || raw === '') return null;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * PURE. `'$12.34 in 24h'` for a `spend` block (program or lane shape), `''` when it carries no figure.
 * The number is fixed to two decimals — money, not a token count.
 */
function spendTextOf(value) {
  const spend = _spendValueOf(value);
  const usd = _spendUsdOf(spend);
  return usd === null ? '' : `$${usd.toFixed(2)} in ${SPEND_WINDOW_TEXT}`;
}

/** PURE: the program header's own spelling (the board's `program_usd`). */
function programSpendText(value) {
  return spendTextOf(value);
}

/** PURE: a lane ROW's spelling (the board's `spend.lanes[]` entry, or a lane payload with `usd_24h`). */
function laneSpendText(value) {
  return spendTextOf(value);
}

/** PURE: does this block say its reading is old (or that the read failed)? */
function _spendIsStale(spend) {
  return Boolean(spend && typeof spend === 'object' && spend.stale === true);
}

/**
 * The spend mark as markup for a program header or a lane row: one `<span class="program-spend">` with
 * the figure, plus a muted `<span class="program-spend-stale">stale</span>` when the block says so.
 * `''` when the value carries no `spend` block at all, so an un-wired caller's markup is byte-identical
 * to what it was before this change.
 *
 * The figure is a NUMBER this module formats itself (never a server string), and it still goes through
 * the caller's `escHtml` like every other renderer here — so there is nothing here to inject.
 * @param {object} value any row/program payload that may carry `spend`
 * @param {{escHtml?:Function, esc?:Function}} [h] the caller's escaper
 * @returns {string}
 */
function spendHtml(value, h) {
  const spend = _spendValueOf(value);
  if (!spend) return '';
  const text = spendTextOf(value);
  const stale = _spendIsStale(spend);
  if (!text && !stale) return '';
  const esc = _esc(h);
  const parts = [];
  if (text) {
    parts.push('<span class="program-spend" title="' + esc(`Spend in the last ${SPEND_WINDOW_TEXT} (usage ledger)`)
      + '">' + esc(text) + '</span>');
  }
  if (stale) {
    parts.push('<span class="program-spend-stale" title="' + esc('The usage ledger reading is old or unreadable — this figure may not be current')
      + '">' + esc('stale') + '</span>');
  }
  return parts.join('');
}

// The <span> classes that carry a row's displayed title -- Active-list lane rows (`label`,
// relabelled by index.html _activeSessionRowHtml), desktop Recent rows (`recent-msg-text`) and phone
// rows (`session-title`, public/m/app.js). A span with child markup (a filter highlight) is never
// touched.
const PROGRAM_ROW_TITLE_CLASSES = ['label', 'recent-msg-text', 'session-title'];

/**
 * PURE. `program` is the row's (or its owner's) payload value `{label, lane?}`.
 * Strips, repeatedly (<=3 passes), a leading `${label}/${lane}: `, `${lane}: ` or `${label}: ` (the
 * lane forms only when lane is a non-empty string), then one leading `${label}/`. Returns `title`
 * unchanged when the result would be empty/whitespace, or when BOTH label and lane are missing.
 *
 * The strip key is the label (`p.label`). Programs created before the change had their EM
 * session renamed to the program slug by program_start, so the label equals the old slug for them and
 * the legacy strip keeps working.
 * The old single-pass prefix helper is folded in here — the strip is
 * this function's own business, and the server's `titleView.base` already strips the lane prefix once,
 * so grouped rows can render `base` directly (titleViewText(view, {grouped:true})).
 */
function programRowLabel(title, program) {
  const text = typeof title === 'string' ? title : String(title == null ? '' : title);
  const p = program && typeof program === 'object' ? program : null;
  const key = p && p.label != null ? String(p.label) : '';
  const lane = p && typeof p.lane === 'string' ? p.lane : '';
  if (!key && !lane) return text;
  const prefixes = [];
  if (lane) { prefixes.push(`${key}/${lane}: `); prefixes.push(`${lane}: `); }
  if (key) prefixes.push(`${key}: `);
  const stripOnce = (value) => {
    for (const prefix of prefixes) {
      if (value.startsWith(prefix)) return value.slice(prefix.length);
    }
    return value;
  };
  let out = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = stripOnce(out);
    if (next === out) break;
    out = next;
  }
  if (key && out.startsWith(`${key}/`)) out = out.slice(key.length + 1);
  if (!out.trim()) return text;
  return out;
}

// The reverse of the module's escaping for the five entities the row renderers emit (&amp; last, so a
// once-escaped `&amp;lt;` reads back as `&lt;` and not as `<`).
function _unescapeRowText(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&amp;/g, '&');
}

// The whitespace-separated class tokens of an opening tag's attribute string.
function _classTokens(attrs) {
  const match = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(String(attrs || ''));
  if (!match) return [];
  const raw = match[1] != null ? match[1] : match[2];
  return String(raw).split(/\s+/).filter(Boolean);
}

/**
 * Rewrites every plain-text `<span>` in `html` whose class list contains one of
 * PROGRAM_ROW_TITLE_CLASSES: `text = unescape(inner)`; `label = programRowLabel(text, program)`; when
 * `label !== text` the inner becomes `esc(label)` and the opening tag gains ` title="${esc(text)}"`
 * unless it already carries a `title` attribute. A span with child markup (no `<` in its content is
 * required) and any other html byte are returned byte-identical. Never throws: a non-string input is
 * returned as a string.
 */
function relabelProgramRowHtml(html, program, h) {
  const source = typeof html === 'string' ? html : String(html == null ? '' : html);
  const p = program && typeof program === 'object' ? program : null;
  const key = p ? String(p.label == null ? '' : p.label) : '';
  const lane = p && typeof p.lane === 'string' ? p.lane : '';
  if (!key && !lane) return source;
  const esc = _esc(h);
  return source.replace(/<span\b([^>]*)>([^<]*)<\/span>/g, (match, attrs, inner) => {
    const classes = _classTokens(attrs);
    if (!classes.some((name) => PROGRAM_ROW_TITLE_CLASSES.includes(name))) return match;
    const text = _unescapeRowText(inner);
    const label = programRowLabel(text, p);
    if (label === text) return match;
    const titleAttr = /(?:^|\s)title\s*=/.test(attrs) ? '' : ` title="${esc(text)}"`;
    return `<span${attrs}${titleAttr}>${esc(label)}</span>`;
  });
}

/**
 * The Recent-sessions model. `rows` is the recent list (each row may carry `program`, and a
 * fleet row is just another row); the answer is one entry per program, expanded in the order
 * EM → TLs → workers, plus the non-program rows in their original order.
 *
 * The USER-GROUP layer runs
 * FIRST (the rule order), so `groups` holds one entry per user group and `programs`/`rest` describe
 * only the rows no group claimed -- exactly the split the Active tree makes. With no group stamp
 * anywhere the shape is the earlier one (`groups: []`, same `programs`, same `rest` bytes).
 */
function recentProgramModel(rows, opts) {
  const options = opts || {};
  const grouped = recentGroupModel(rows, options);
  const group = typeof options.groupByProgram === 'function' ? options.groupByProgram : _groupByProgram();
  if (!group) return { programs: [], groups: grouped.groups, rest: grouped.rest };
  const byProgram = group(grouped.rest, options);
  const programs = byProgram.programs.map((entry) => {
    const flat = [];
    if (entry.em) flat.push({ row: entry.em, role: 'em' });
    for (const lane of entry.lanes) {
      if (lane.tl) flat.push({ row: lane.tl, role: 'tl' });
      for (const worker of lane.workers) flat.push({ row: worker, role: 'worker' });
    }
    return { program: entry.program, em: entry.em, lanes: entry.lanes, rows: flat, count: flat.length };
  });
  return { programs, groups: grouped.groups, rest: byProgram.rest };
}

// ── The Recent list's
// USER-GROUP layer ────────────────────────────────────────────────────────────────────────────────
//
// A group appears in Active iff a member is live and in Recent iff a member is not, so the SAME
// group id/name/pin reaches both lists from the one server stamp (lib/session-group-stamp.js). This
// module owns only the Recent half of the DRAWING: `public/js/core/user-groups.js` owns the rule
// (`groupByUserGroup`, `userGroupExpanded`, the pin control) and `public/js/core/active-session-tree.js`
// owns the Active half, so nothing here is a second implementation of anything.
//
// A pinned group is hoisted above everything else -- "the top of Recent where starred rows go
// today" -- and an unpinned group is drawn after the program block, in `groupByUserGroup`'s
// first-appearance order. A program member keeps its program block INSIDE its group.

/** The user-group rule, read the dual-runtime way (browser globals, else the sibling module). */
function _resolveUserGroups() {
  if (typeof groupByUserGroup === 'function') {
    return {
      groupByUserGroup,
      groupPinButtonHtml: typeof groupPinButtonHtml === 'function' ? groupPinButtonHtml : null,
      userGroupExpanded: typeof userGroupExpanded === 'function' ? userGroupExpanded : null,
      rowGroupStamp: typeof rowGroupStamp === 'function' ? rowGroupStamp : null,
      groupRollupCounts: typeof groupRollupCounts === 'function' ? groupRollupCounts : null,
      groupChipText: typeof groupChipText === 'function' ? groupChipText : null,
      groupRollupBucket: typeof groupRollupBucket === 'function' ? groupRollupBucket : null,
    };
  }
  if (typeof require === 'function') {
    try {
      const mod = require('./user-groups.js');
      return mod && typeof mod.groupByUserGroup === 'function' ? mod : null;
    } catch { return null; }
  }
  return null;
}

/**
 * The SYSTEM-group rule, read the dual-runtime way -- the same
 * `public/js/core/service-groups.js` the Active tree reads (`serviceGroupStamps`), so the two lists
 * cannot drift about which rows belong under a service head.
 */
function _resolveServiceGroups() {
  if (typeof serviceGroupStamps === 'function') return { serviceGroupStamps };
  if (typeof require === 'function') {
    try {
      const mod = require('./service-groups.js');
      return mod && typeof mod.serviceGroupStamps === 'function' ? mod : null;
    } catch { return null; }
  }
  return null;
}

/**
 * Split the Recent rows into user groups and everything else, with the same rule the Active
 * list runs (`groupByUserGroup`): first-appearance order, members in the caller's order (the caller
 * sorts by `position`). Never throws; a payload with no group stamp answers `{groups: [], rest: all}`.
 *
 * After the user-group rule, the SAME rows ride the SYSTEM-group rule
 * (`service-groups.js#serviceGroupStamps`) -- a reaped one-off attempt's Recent row carries the service
 * stamp the Active tree nests it under (`parentService`), so it groups under "Merge queue · <target>" /
 * "Fleet sync · <repo>" instead of scattering as a loose row. The order is the one the Active tree
 * runs (user group -> program -> service), and only the DEFAULT reader reaches the service rule: a
 * caller that named its own `groupOf` (the phone, a group's own body) keeps full control.
 * @param {Array<object>} rows
 * @param {{groupOf?: Function}} [opts]
 * @returns {{groups: Array<object>, rest: Array<object>}}
 */
function recentGroupModel(rows, opts) {
  const options = opts || {};
  const list = Array.isArray(rows) ? rows : [];
  const rule = _resolveUserGroups();
  if (!rule) return { groups: [], rest: list.slice() };
  const groupOpts = typeof options.groupOf === 'function' ? { groupOf: options.groupOf } : undefined;
  const grouped = rule.groupByUserGroup(list, groupOpts) || {};
  const userGroups = Array.isArray(grouped.groups) ? grouped.groups : [];
  const rest = Array.isArray(grouped.rest) ? grouped.rest : list.slice();
  if (typeof options.groupOf === 'function') return { groups: userGroups, rest: rest };
  const systemRule = _resolveServiceGroups();
  const serviced = systemRule && typeof systemRule.serviceGroupStamps === 'function'
    ? systemRule.serviceGroupStamps(rest) : null;
  if (!serviced || !Array.isArray(serviced.groups) || !serviced.groups.length) {
    return { groups: userGroups, rest: rest };
  }
  return { groups: userGroups.concat(serviced.groups), rest: serviced.rest };
}

// Members render in the server's `position` order, ties keeping the caller's own order -- the same
// comparator the Active tree uses (_userGroupItem, public/js/core/active-session-tree.js).
function _sortByPosition(members) {
  return members.map((row, index) => ({ row, index })).sort((a, b) => {
    const pa = Number(a.row && a.row.group && a.row.group.position) || 0;
    const pb = Number(b.row && b.row.group && b.row.group.position) || 0;
    return pa === pb ? a.index - b.index : pa - pb;
  }).map((entry) => entry.row);
}

/** The group's disclosure state: the SAME `group_expanded` pref as Active, default collapsed. */
function _recentGroupOpen(group, options) {
  const rule = _resolveUserGroups();
  const map = options.groupExpandedMap !== undefined ? options.groupExpandedMap : options.groupExpanded;
  if (rule && typeof rule.userGroupExpanded === 'function') {
    return rule.userGroupExpanded(map, group.id, { filtering: options.filtering === true });
  }
  if (options.filtering === true) return true;
  return !!(map && typeof map === 'object' && map[String(group.id)] === true);
}

// The id as an inline handler's argument: JS-escaped first (`'` -> `\'`), then HTML-escaped for the
// attribute. Mirrors public/js/core/session-group-menu.js's pair, so an id can never break the markup.
function _handlerArg(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * The group's own `<details class="recent-group">`: the head (name, pin, Ungroup) and the
 * members. The pin control is user-groups.js's own (`groupPinButtonHtml` -- one pin, not two), and
 * Ungroup calls the page's one entry point (`ungroup`, public/js/session-group-actions.js). Both
 * handlers stop the event so a click on a control never toggles the disclosure. Every dynamic value
 * goes through the caller's `escHtml`/`esc`.
 *
 * A `kind:'system'` group (the merge-queue / sync service heads) draws
 * the same disclosure with NO pin and NO Ungroup -- "system groups are not pinnable in v1", and the
 * reaper owns their membership and their close. Its name is the server's own label.
 */
function _recentGroupHtml(group, options, esc) {
  const id = String(group.id == null ? '' : group.id);
  const name = group.name == null ? id : String(group.name);
  const display = name || id;
  const system = String(group.groupKind || group.kind || '') === 'system';
  const members = _sortByPosition(Array.isArray(group.members) ? group.members : []);
  const bodyOptions = { ...options, groupOf: () => null }; // one group per row, so the members never re-group
  const body = _recentProgramPartsHtml(recentProgramModel(members, bodyOptions), bodyOptions);
  const pinRule = _resolveUserGroups();
  const pin = !system && pinRule && typeof pinRule.groupPinButtonHtml === 'function'
    ? pinRule.groupPinButtonHtml(id, name, group.pinned === true, esc, _handlerArg) : '';
  // The pin control is user-groups.js's own, control for control -- but a control inside a
  // `<summary>` would also flip the disclosure, so it is wrapped in one stopping click (the Ungroup
  // button stops its own event the same way). The button's own bytes stay the Active head's.
  const pinWrap = pin ? '<span class="recent-group-pin" onclick="event.stopPropagation()">' + pin + '</span>' : '';
  const arg = _handlerArg(id);
  const ungroup = system ? '' : '<button type="button" class="recent-group-ungroup" data-group-ungroup="' + esc(id) + '"'
    + ' title="Ungroup ' + esc(display) + '" aria-label="Ungroup ' + esc(display) + '"'
    + ' onclick="event.preventDefault();event.stopPropagation();ungroup(\'' + arg + '\')">Ungroup</button>';
  return '<details class="recent-group" data-group-id="' + esc(id) + '"' + (_recentGroupOpen(group, options) ? ' open' : '') + '>'
    + '<summary class="recent-group-summary">'
    + '<span class="recent-group-name" title="' + esc(display) + '">' + esc(display) + '</span>'
    + '<span class="recent-group-count">' + esc(members.length) + '</span>'
    + pinWrap + ungroup
    + '</summary>' + body + '</details>';
}

/** The program/loose-row bytes: one collapsible row per program, then every other row verbatim. */
function _recentProgramPartsHtml(model, options) {
  const itemHtml = typeof options.itemHtml === 'function' ? options.itemHtml : null;
  const list = Array.isArray(model && model.rest) ? model.rest : [];
  if (!itemHtml) return '';
  if (!model || !model.programs.length) return list.map((row) => itemHtml(row, null)).join('');
  const esc = _esc(options);
  const parts = [];
  for (const entry of model.programs) {
    const label = String((entry.program && entry.program.label) || (entry.program && entry.program.id) || 'program');
    const open = options.collapsedProgramIds && options.collapsedProgramIds.has
      ? !options.collapsedProgramIds.has(entry.program.id) : true;
    const body = entry.rows.map((item) => relabelProgramRowHtml(itemHtml(item.row, item.role), item.row && item.row.program, { escHtml: esc })).join('');
    // The program HEADER's `$X in 24h` (+ the muted stale mark), when the group's payload
    // carries the board's `spend` block. `groupByProgram` today answers `{id, label}` alone, so this is
    // byte-identical to the earlier summary until a caller hands a spend value through.
    const spendMarkup = spendHtml(entry.program, { escHtml: esc });
    parts.push(`<details class="recent-program" data-program-id="${esc(entry.program.id)}" data-program-label="${esc(label)}"${open ? ' open' : ''}><summary class="recent-program-summary"><span class="program-sep-glyph" aria-hidden="true">◆</span><span class="program-sep-label" title="${esc(label)}">${esc(label)}</span>${spendMarkup}</summary>${body}</details>`);
  }
  for (const row of list) parts.push(itemHtml(row, null));
  return parts.join('');
}

/**
 * The Recent-sessions HTML. One collapsible `<details>` per program (expanded order
 * EM → TLs → workers, `recentProgramModel`'s rows), then every non-program row exactly as the
 * caller rendered it before. `opts.itemHtml(row)` is the caller's OWN row renderer -- this module
 * never re-implements a session row, so a row looks the same inside and outside a program.
 * With no program rows the caller's own output is returned verbatim.
 */
function recentProgramRowsHtml(rows, opts) {
  const options = opts || {};
  const itemHtml = typeof options.itemHtml === 'function' ? options.itemHtml : null;
  const list = Array.isArray(rows) ? rows : [];
  if (!itemHtml) return '';
  const model = recentProgramModel(list, options);
  // With no user group anywhere the output is the earlier bytes, untouched (the whole
  // group layer is behind this one check). With groups, hoists the PINNED ones to the top, then the
  // program block, then the unpinned groups -- each group's own rows are rendered by the same
  // `_recentProgramPartsHtml`, so a row looks identical inside and outside a group.
  if (!model.groups.length) return _recentProgramPartsHtml(model, options);
  const esc = _esc(options);
  const parts = [];
  for (const group of model.groups) if (group.pinned === true) parts.push(_recentGroupHtml(group, options, esc));
  parts.push(_recentProgramPartsHtml(model, options));
  for (const group of model.groups) if (group.pinned !== true) parts.push(_recentGroupHtml(group, options, esc));
  return parts.join('');
}

/** The phone home uses the SAME `groupByProgram` export as the desktop screens. */
function phoneProgramModel(rows, opts) {
  const options = opts || {};
  const group = typeof options.groupByProgram === 'function' ? options.groupByProgram : _groupByProgram();
  if (!group) return { programs: [], rest: Array.isArray(rows) ? rows.slice() : [] };
  return group(rows, options);
}

// The phone's cards carry the membership value either on the card itself (the
// standup snapshot row) or under `meta` (the box-relayed session payload) -- never a wrapper.
function _phoneProgramOf(card) {
  return (card && (card.program || (card.meta && card.meta.program))) || null;
}

// ── The phone's USER-GROUP layer ────
//
// The rule order runs here too (user group -> program -> service): the group rule is
// public/js/core/user-groups.js#groupByUserGroup -- the very export the desktop Active tree and the
// desktop Recent list run -- so the phone cannot drift about which cards belong to which group. The
// card carries the stamp the server put there (lib/session-group-stamp.js stamps the standup payload
// through lib/program/payload-program.js#annotateProgramRows), so this module reads it and nothing
// else: no second membership store, no fetch.
//
// The group is drawn as one `<details class="phone-group" data-group-id>` per group -- the phone's
// native disclosure, exactly like `<details class="phone-program">` -- whose `<summary>` is the ONE
// head: the group name, the rollup chip text and the pin control (user-groups.js#groupPinButtonHtml, so
// the phone and the desktop draw the same pin). The default is COLLAPSED;
// the phone's remembered OPEN groups arrive as `groupExpandedMap` ({[groupId]: true}, the same option the
// desktop Recent list reads) or, in the browser, from public/m/program-collapse.js, which is where app.js
// already keeps the phone's per-group disclosure state.
//
// A pinned group is hoisted above the program block; unpinned groups follow it. With no group
// stamp anywhere the output is the earlier bytes, untouched.

/** The group's disclosure state. An explicit `groupExpandedMap` wins; else the phone's own store. */
function _phoneGroupOpen(group, options, rule) {
  const map = options.groupExpandedMap !== undefined ? options.groupExpandedMap : _phoneCollapseMap();
  if (rule && typeof rule.userGroupExpanded === 'function') {
    return rule.userGroupExpanded(map, group.id, { filtering: options.filtering === true });
  }
  if (options.filtering === true) return true;
  return !!(map && typeof map === 'object' && map[String(group.id)] === true);
}

/** public/m/program-collapse.js#groupExpandedMap, read lazily (a page that never loaded it is collapsed). */
function _phoneCollapseMap() {
  const scope = typeof globalThis !== 'undefined' ? globalThis : null;
  const api = scope && scope.CTMProgramCollapse;
  return api && typeof api.groupExpandedMap === 'function' ? api.groupExpandedMap() : null;
}

/**
 * The phone's group head: one `<details class="phone-group">`, whose `<summary>` carries
 * the name, the rollup chip and the pin (plus the phone's own "⋯" group-action control, which
 * public/m/session-groups.js reads). The members render through the SAME program layer as the
 * ungrouped cards -- `_phoneProgramRows` -- so a card looks identical inside and outside a group, and a
 * program member keeps its `<details class="phone-program">` inside its group. Every dynamic
 * value goes through the caller's `escHtml`.
 */
function _phoneGroupHtml(group, options, esc, itemHtml, programOf, rule) {
  const id = String(group && group.id == null ? '' : group.id);
  const name = group && group.name != null ? String(group.name) : id;
  const display = name || id;
  const members = _phoneGroupMembers(Array.isArray(group && group.members) ? group.members : [], rule);
  const counts = rule && typeof rule.groupRollupCounts === 'function'
    ? rule.groupRollupCounts(members, options.bucketOf)
    : { sessions: members.length, running: 0, waiting: 0 };
  const chipText = rule && typeof rule.groupChipText === 'function' ? rule.groupChipText(counts) : '';
  const bucket = rule && typeof rule.groupRollupBucket === 'function' ? rule.groupRollupBucket(counts) : '';
  const pin = rule && typeof rule.groupPinButtonHtml === 'function'
    ? rule.groupPinButtonHtml(id, name, group.pinned === true, esc, _handlerArg) : '';
  const open = _phoneGroupOpen(group, options, rule);
  const body = _phoneProgramRows(members, options, itemHtml, programOf).join('');
  return '<details class="phone-group" data-group-id="' + esc(id) + '" data-status-bucket="' + esc(bucket) + '"'
    + (open ? ' open' : '') + '>'
    + '<summary class="phone-group-summary" aria-controls="phone-group-members-' + esc(id) + '">'
    + '<span class="group-sep-glyph" aria-hidden="true">▣</span>'
    + '<span class="phone-group-name" title="' + esc(display) + '">' + esc(display) + '</span>'
    + '<span class="phone-group-count">' + esc(counts.sessions) + '</span>'
    + '<span class="phone-group-chip" title="' + esc(chipText) + '">' + esc(chipText) + '</span>'
    + pin
    + '<button type="button" class="phone-group-more" data-phone-group-more="' + esc(id) + '"'
    + ' aria-haspopup="dialog" aria-label="' + esc('Group actions for ' + display) + '">&#8943;</button>'
    + '</summary>'
    + '<div class="phone-group-body" id="phone-group-members-' + esc(id) + '">' + body + '</div>'
    + '</details>';
}

/**
 * The group's members, in `position` order, as the desktop group body already renders its members (`_sortByPosition`) --
 * the ONE difference being that a phone card may carry the stamp on itself or under `meta`, so the
 * stamp is read through the rule's own reader (`user-groups.js#rowGroupStamp`). A missing `position`
 * is 0 for every member, so the caller's own bucket order is what shows. Never throws.
 */
function _phoneGroupMembers(members, rule) {
  const stampOf = rule && typeof rule.rowGroupStamp === 'function' ? rule.rowGroupStamp : null;
  const positionOf = (row) => {
    const group = stampOf ? stampOf(row) : (row && row.group);
    return Number(group && group.position) || 0;
  };
  return members.map((row, index) => ({ row, index })).sort((a, b) => {
    const pa = positionOf(a.row);
    const pb = positionOf(b.row);
    return pa === pb ? a.index - b.index : pa - pb;
  }).map((entry) => entry.row);
}

// The phone's bucket reader, the SAME default `groupRollupCounts` falls back to (`row.bucket`), so
// the section a group lands in and the chip it draws are counted from one reader.
function _phoneBucketReader(options) {
  return typeof options.bucketOf === 'function' ? options.bucketOf : (row) => (row && row.bucket);
}

/** The group id a card carries, trimmed -- the reader `groupByUserGroup` groups by. '' when ungated. */
function _phoneCardGroupId(groupOf, card) {
  const stamp = groupOf ? groupOf(card) : null;
  if (!stamp || typeof stamp !== 'object' || !stamp.id) return '';
  return String(stamp.id).trim();
}

/**
 * Does THIS section draw the group -- the one place its
 * head (and therefore its `phone-group-members-<id>` DOM id) is emitted? The pinned section draws every
 * pinned group; any other section draws an unpinned group whose ROLLUP bucket is its own, so a group
 * whose members span buckets is neither drawn twice nor drawn with a partial rollup. The rollup
 * precedence (`groupRollupBucket`) knows only needs-you / running / the quiet bucket, so a group with
 * neither running nor waiting members is placed by the bucket its members actually carry -- which is how
 * an all-inactive group still gets its head, in the Inactive section. Never throws.
 */
function _phoneGroupInSection(group, rule, options) {
  const bucket = String(options.bucket == null ? '' : options.bucket);
  if (bucket === 'pinned') return group.pinned === true;
  if (group.pinned === true) return false;
  if (bucket === 'all') return true; // a flat list (the Agents tab) draws every unpinned group
  const members = Array.isArray(group.members) ? group.members : [];
  const read = _phoneBucketReader(options);
  const counts = rule && typeof rule.groupRollupCounts === 'function'
    ? rule.groupRollupCounts(members, read)
    : { sessions: members.length, running: 0, waiting: 0 };
  const rollup = rule && typeof rule.groupRollupBucket === 'function' ? rule.groupRollupBucket(counts) : '';
  if (rollup === 'needs_you' || rollup === 'running') return rollup === bucket;
  return String(read(members[0]) || 'recent') === bucket;
}

/**
 * The EM id a program head's
 * DOOR opens, read off the stamp every row of the program carries (`program.emSessionId`)
 * the first non-empty id that no row of THIS head already shows. `rows` is `entry.rows` -- `{row, role}`
 * entries (a bare card is accepted too). An id that equals one of the head's own row ids is skipped:
 * the EM is then on screen already, so the door would be a lie. Returns '' when no id is known (the
 * caller then emits no door and keeps today's bytes). Never throws -- a hostile `programOf` reads as
 * "no id".
 */
function _phoneProgramEmId(rows, programOf) {
  const list = Array.isArray(rows) ? rows : [];
  const read = typeof programOf === 'function' ? programOf : _phoneProgramOf;
  const shown = new Set();
  for (const item of list) {
    const row = item && item.row != null ? item.row : item;
    if (row && row.id != null) shown.add(String(row.id));
  }
  for (const item of list) {
    const row = item && item.row != null ? item.row : item;
    let program = null;
    try { program = read(row); } catch { program = null; } /* expected: a caller's programOf may reject an unknown row */
    const id = program && program.emSessionId;
    if (typeof id === 'string' && id.trim() && !shown.has(id)) return id;
  }
  return '';
}

// ── The phone's
// program-rollup overlay ───────────────────────────────────────────────────────────────────────────
//
// The phone draws no lanes chip, so an EM card whose lanes run read "Idle" (its own status) inside a
// program head whose lanes are running. These two pure helpers put the rule on the phone
// card as a DISPLAY field, `card.programDisplay`, read BESIDE `card.bucket` -- never in place of it:
// `card.bucket` / `cardBucket()` and every decision keyed on them (the dismiss affordance, the
// detail header) keep reading the session's own state, so the status-verdict lint's `phone-lane-assign`
// ceiling (0) holds.

/**
 * Write the derived program-rollup status onto every card of `cards`, IN PLACE, as
 * `card.programDisplay` (the object, or null: a non-EM card, an EM whose own state is not plain Idle
 * or a program with no running/waiting lane). `opts.bucketOf(card)` is the phone bucket reader
 * (`cardBucket`), `opts.ownOf(card)` the own status pill (`verdictPillForCard` -> {cls, text}), and
 * `opts.programOf(card)` names the stamp (default: the card's own `program` / `meta.program`). Lane cards
 * are grouped by program id and tallied through `programLaneCounts` (running/needs_you -> running/
 * waiting); `counts.lanes` counts the lanes whose stamp is not `ended`. Never throws; returns
 * `cards`.
 */
function stampProgramRowDisplay(cards, opts) {
  const options = opts || {};
  const list = Array.isArray(cards) ? cards : Array.from(cards || []);
  const bucketOf = typeof options.bucketOf === 'function' ? options.bucketOf : null;
  const ownOf = typeof options.ownOf === 'function' ? options.ownOf : null;
  const programOf = typeof options.programOf === 'function' ? options.programOf : _phoneProgramOf;
  const rule = _resolveProgramGroups();
  const stampOf = (card) => { const program = programOf(card); return program && typeof program === 'object' ? program : null; };
  const idOf = (card) => { const program = stampOf(card); return program ? String(program.id == null ? '' : program.id).trim() : ''; };
  const isEm = (card) => { const program = stampOf(card); return String((program && program.role) || '').trim().toLowerCase() === 'em'; };
  const laneRows = new Map();  // programId -> [{id, session: card}]  (the shape programLaneCounts reads)
  const laneCards = new Map(); // programId -> [card]                (for the `lanes` tally)
  for (const card of list) {
    const id = idOf(card);
    if (!id || isEm(card)) continue;
    if (!laneRows.has(id)) { laneRows.set(id, []); laneCards.set(id, []); }
    laneRows.get(id).push({ id: card.id, session: card });
    laneCards.get(id).push(card);
  }
  const counts = new Map();
  for (const [id, rows] of laneRows) {
    const tally = rule && typeof rule.programLaneCounts === 'function'
      ? rule.programLaneCounts(rows, (_laneId, card) => ({ running: 'running', needs_you: 'waiting' }[bucketOf ? bucketOf(card) : ''] || 'idle'))
      : { running: 0, waiting: 0 };
    tally.lanes = laneCards.get(id).filter((card) => { const program = stampOf(card); return !(program && program.ended === true); }).length;
    counts.set(id, tally);
  }
  for (const card of list) {
    const id = idOf(card);
    const tally = id ? counts.get(id) : null;
    const own = isEm(card) && ownOf ? ownOf(card) : null;
    card.programDisplay = (own && tally && rule && typeof rule.programRowDisplayStatus === 'function')
      ? rule.programRowDisplayStatus(own, tally) : null;
  }
  return list;
}

/**
 * The phone bucket a card belongs in -- the DERIVED one while `card.programDisplay` is set (the
 * bucket: 'running' -> 'running', 'waiting' -> 'needs_you'), else `fallbackBucket` (the caller's own
 * `cardBucket(card)`). Sections and the row rail read this; this keeps `card.bucket`/`cardBucket`
 * unchanged for every decision. Never throws.
 */
function programDisplayBucket(card, fallbackBucket) {
  const display = card && card.programDisplay;
  if (!display) return fallbackBucket;
  return display.bucket === 'waiting' ? 'needs_you' : 'running';
}

/**
 * The derived rollup pill for ONE collapsed program head, read off the program's EM card in the
 * WHOLE list (`options.allCards`, the phone's section/flat caller), else the head's own `list`. '' unless
 * that EM card carries `programDisplay` (the stamp), so a header with no derived status keeps today's
 * bytes. Every value goes through the caller's `esc`. Never throws.
 */
function _phoneProgramStatusHtml(program, options, list, programOf, esc) {
  const id = String((program && program.id) == null ? '' : program.id);
  const all = Array.isArray(options.allCards) ? options.allCards : list;
  // The head summarizes EVERY member card of the program -- the EM included, whatever the EM's own pill
  // says -- so a collapsed group can never hide a lane that is ready or blocked. The bucket reader is
  // THIS file's own phone reader (`_phoneBucketReader(options)`: the caller's `options.bucketOf`, else
  // `row.bucket`), the same one the user-group head already counts with, so the head needs no new
  // app.js wiring. `''` when the rollup is null (nothing ranks above idle) -- today's bytes for a
  // program whose members are all idle, and for a caller whose cards carry no bucket and no lane report
  // (an older payload, or a realm that never loaded program-groups.js: then `rule` is null and the
  // pre-change `card.programDisplay` read below still decides).
  const rule = _resolveProgramGroups();
  if (rule && typeof rule.programAttentionRollup === 'function' && typeof rule.memberAttention === 'function') {
    const bucketOf = _phoneBucketReader(options);
    const members = all.filter((card) => {
      const stamp = programOf(card);
      return !!stamp && typeof stamp === 'object' && String(stamp.id == null ? '' : stamp.id) === id;
    });
    if (members.length) {
      const rollup = rule.programAttentionRollup(members.map((card) => rule.memberAttention(card, bucketOf(card))));
      if (rollup) {
        return `<span class="state-chip verdict ${esc(rollup.cls)} program-rollup phone-program-status" title="${esc(rollup.title)}">${esc(rollup.text)}</span>`;
      }
      // Nothing in the program ranks above idle (an older payload carries neither a bucket nor a lane
      // report), so the head keeps TODAY's read -- the EM card's own derived rollup.
    }
  }
  for (const card of all) {
    const stamp = programOf(card);
    if (!stamp || typeof stamp !== 'object') continue;
    if (String(stamp.id == null ? '' : stamp.id) !== id) continue;
    if (String(stamp.role || '').trim().toLowerCase() !== 'em') continue;
    const display = card.programDisplay;
    if (!display) return '';
    return `<span class="state-chip verdict ${esc(display.cls)} program-rollup phone-program-status" title="${esc(display.title)}">${esc(display.text)}</span>`;
  }
  return '';
}

/** The program half of the phone's rows, over whatever list it is handed (a bucket, or a group body). */
function _phoneProgramRows(list, options, itemHtml, programOf) {
  const out = [];
  const model = recentProgramModel(list, { ...options, programOf, groupOf: () => null });
  if (!model.programs.length) {
    for (const card of list) out.push(itemHtml(card, null));
    return out;
  }
  const esc = _esc(options);
  for (const entry of model.programs) {
    const label = String((entry.program && entry.program.label) || (entry.program && entry.program.id) || 'program');
    // A group is OPEN only when the caller's `expandedProgramIds` names it (the phone's rule: closed
    // by default, the user's own opened set drives it). The legacy `collapsedProgramIds` rule is kept
    // for a caller that still passes it, and a bare call keeps the pre-change default (`open`).
    // The `alwaysOpen` option is RETIRED -- a PINNED program group now
    // follows the same rule as every other phone group (collapsed by default; the store decides).
    const open = options.expandedProgramIds && options.expandedProgramIds.has
      ? options.expandedProgramIds.has(entry.program.id)
      : options.collapsedProgramIds && options.collapsedProgramIds.has
        ? !options.collapsedProgramIds.has(entry.program.id) : true;
    // This made a
    // collapsed program's EM (main) session visible;
    // It also fixes WHERE it lands. While the group is COLLAPSED its EM row is drawn AFTER this
    // `<details>`, in its own `.phone-program-em-outside` wrapper -- so a folded program's main session
    // reads as that program's member instead of falling under the PREVIOUS program's head -- and is left
    // OUT of the body (never repeated). NOTHING of a program is ever pushed before its own head; with
    // several adjacent collapsed programs each EM now sits directly under its own header. While OPEN the
    // EM stays the first body row and the bytes are the earlier ones, byte for byte.
    const collapsed = open !== true;
    const emItem = collapsed ? entry.rows.find((item) => item.role === 'em') : null;
    const emRow = emItem ? relabelProgramRowHtml(itemHtml(emItem.row, 'em'), programOf(emItem.row), { escHtml: esc }) : '';
    const bodyRows = emItem ? entry.rows.filter((item) => item !== emItem) : entry.rows;
    const body = bodyRows.map((item) => relabelProgramRowHtml(itemHtml(item.row, item.role), programOf(item.row), { escHtml: esc })).join('');
    // When the program's own EM is NOT among these rows (filtered out, idle, or homed in
    // another section), the body opens with ONE door to it, read off the stamp -- AFTER `</summary>`,
    // never inside it (WHATWG html#2272 / APG: a summary stays a pure toggle; the delegated
    // `[data-open-session]` handler -- public/m/app.js -- opens the id exactly once). `entry.em` set, or
    // no id known, leaves the bytes exactly as they were. While collapsed the door moves into
    // the AFTER-head wrapper too, so a folded program still offers the way to its main session.
    const emId = entry.em ? '' : _phoneProgramEmId(entry.rows, programOf);
    const door = emId ? `<button type="button" class="phone-program-em-door" data-open-session="${esc(emId)}">Open main session</button>` : '';
    // The collapsed program's out-of-fold row
    // -- the EM itself when it is in the list, else its door -- is drawn AFTER `</details>`, wrapped so
    // the stylesheet can indent it like a member row (`.phone-program-em-outside > .session-row`) and put
    // the group-end line on whatever follows the whole block. Never emitted before the program's head.
    const outside = collapsed ? (emRow || door) : '';
    const outsideHtml = outside ? `<div class="phone-program-em-outside" data-program-em-of="${esc(entry.program.id)}">${outside}</div>` : '';
    // The same spend mark beside the count, from the same `spend` block — see the desktop row.
    const spendMarkup = spendHtml(entry.program, { escHtml: esc });
    // The collapsed head carries the derived rollup pill too (the program group is
    // collapsed by default). '' unless the program's EM card was stamped, so the bytes are unchanged
    // whenever no derived status shows.
    const programStatus = _phoneProgramStatusHtml(entry.program, options, list, programOf, esc);
    out.push(`<details class="phone-program" data-program-id="${esc(entry.program.id)}" data-program-label="${esc(label)}"${open ? ' open' : ''}><summary class="phone-program-summary"><span class="program-sep-glyph" aria-hidden="true">◆</span><span class="program-sep-label" title="${esc(label)}">${esc(label)}</span><span class="phone-program-count">${esc(entry.count)}</span>${programStatus}${spendMarkup}</summary>${collapsed ? '' : door}${body}</details>${outsideHtml}`);
  }
  for (const card of model.rest) out.push(itemHtml(card, null));
  return out;
}

/**
 * The phone Home's and Agents tab's rows for ONE status bucket. `cards` is the
 * bucket's lead cards in display order; `opts.itemHtml(card, role)` is the phone's OWN unit renderer
 * (`homeCardUnitHtml`), so a card looks identical inside and outside a group. One
 * `<details class="phone-program">` per program (the SAME `groupByProgram` rule as the desktop,
 * expanded EM -> TLs -> workers), then every non-program card in its ORIGINAL order.
 * With no program card at all it returns `itemHtml(card, null)` per card, i.e. today's rows.
 * `opts.expandedProgramIds` (a Set) is the opt-IN rule the phone uses: the attribute is written ONLY
 * for an id the set names, so a caller that passes an empty Set gets every group collapsed (the
 * phone's default -- public/m/program-collapse.js owns that set). `opts.collapsedProgramIds` (the
 * pre-change rule, kept for the callers that already pass it) collapses a group by OMITTING the
 * attribute (`open="false"` would still open it, MDN); with neither option the default is `open`,
 * exactly as before. `opts.alwaysOpen` is RETIRED: it forced a pinned group open; a
 * PINNED program group now follows the same collapse-store rule as any other. Returns string[] -- the
 * shape `rowsFor()` returns today. No cost text.
 *
 * The USER-GROUP layer runs FIRST (the order), so a card whose
 * Stamp names a group renders under that group's head -- one `<details class="phone-group">` per
 * group, pinned groups first, then the program/loose block, then the unpinned groups -- and
 * `opts.groupOf` (default: the card's own stamp, `card.group` else `card.meta.group`) names the
 * rule. With no group card anywhere the bytes are the earlier ones.
 *
 * The returned array carries ONE extra own property, `cardCount`: the number of INPUT cards (the
 * bucket's lead cards). A section header counted lead cards before groups existed and must keep
 * counting cards, while the array's own `length` is now the number of group ENTRIES. It is set on
 * EVERY return path, including the empty list and the no-`itemHtml` one, so a caller can always read
 * `rows.cardCount` and never has to guess whether the list was grouped.
 *
 * (`public/m/app.js` Home + Agents): a section caller passes `opts.allCards` (the WHOLE session list,
 * of which `cards` is one section) and `opts.bucket` (the section's own name, `'pinned'` for the pinned
 * section and `'all'` for a flat list like the Agents tab's). A group is then built from ALL its members
 * and drawn by exactly ONE section -- the pinned section draws every pinned group, every other section
 * draws the unpinned group whose rollup bucket is its own -- so a group that spans buckets is drawn once,
 * holds every member and emits one `phone-group-members-<id>`; its members are dropped from the other
 * sections (never drawn as loose rows) and its cards hoisted elsewhere are not counted in this section's
 * `cardCount`. Escaped values, the pin control and the head bytes are unchanged.
 */
function phoneProgramRowsHtml(cards, opts) {
  const options = opts || {};
  const itemHtml = typeof options.itemHtml === 'function' ? options.itemHtml : null;
  const list = Array.isArray(cards) ? cards : [];
  const out = [];
  out.cardCount = list.length; // the bucket's CARD count, not the number of group entries
  if (!itemHtml) return out;
  const programOf = typeof options.programOf === 'function' ? options.programOf : _phoneProgramOf;
  const rule = _resolveUserGroups();
  const groupOf = typeof options.groupOf === 'function' ? options.groupOf : (rule && rule.rowGroupStamp) || null;
  // With `options.allCards` (the WHOLE session list) and `options.bucket` (this section), every
  // group is built from ALL its members and drawn by ONE section -- the one its rollup bucket names (the
  // pinned section draws every pinned group) -- so a group whose members span buckets is drawn once, holds
  // every member and emits one `phone-group-members-<id>`. Without `allCards` the earlier behavior holds.
  const scoped = Array.isArray(options.allCards);
  const grouped = groupOf && rule ? rule.groupByUserGroup(scoped ? options.allCards : list, { groupOf }) : null;
  const groups = grouped && Array.isArray(grouped.groups) ? grouped.groups : [];
  // No group anywhere: the earlier rows, byte for byte (the whole layer is behind this one check).
  if (!groups.length) {
    for (const row of _phoneProgramRows(list, options, itemHtml, programOf)) out.push(row);
    return out;
  }
  const here = [];
  const away = new Set();
  for (const group of groups) {
    if (!scoped || _phoneGroupInSection(group, rule, options)) here.push(group);
    else away.add(String(group.id == null ? '' : group.id));
  }
  // A member of a group drawn by ANOTHER section is dropped here, so it is on screen exactly once; a
  // member of a group drawn HERE rides inside that head, never as a loose row beside it.
  const loose = [];
  let counted = 0;
  for (const card of list) {
    const id = _phoneCardGroupId(groupOf, card);
    if (id && scoped && away.has(id)) continue;
    if (!id) loose.push(card);
    counted += 1;
  }
  if (scoped) out.cardCount = counted;
  const esc = _esc(options);
  for (const group of here) if (group.pinned === true) out.push(_phoneGroupHtml(group, options, esc, itemHtml, programOf, rule));
  for (const row of _phoneProgramRows(loose, options, itemHtml, programOf)) out.push(row);
  for (const group of here) if (group.pinned !== true) out.push(_phoneGroupHtml(group, options, esc, itemHtml, programOf, rule));
  return out;
}

// ── The LANE chips — "asks EM · proceeding" / "asks EM · blocked" /
// "waiting on you" for the lane's question, and "approval · EM" / "approval · you" for its pending
// approval. Both are pure text derivations over a lane's program payload, so they are unit-testable
// without a DOM and reusable by every screen that draws a lane row.
//
// Adds ONE more chip: the MACHINE a REMOTE lane runs on (`laneMachineChip`).
// Its text is the machine NAME the board publishes on the row's `remote.machine_name` — the ONE
// server-supplied string any chip carries — read through the ONE label policy (`CTMMachineLabel.nameOf`,
// public/js/core/machine-owner-label.js; never an id) and escaped by the caller like every other
// renderer here. A LOCAL lane (and an ADOPTED remote lane) has no `remote` block, so it draws no
// machine chip and today's lane rows are unchanged.
//
// Every other chip string is a MODULE LITERAL below. No other server-supplied text (a question, an
// approval id, a note) is interpolated into a chip — not even into a `title` — so there is nothing here
// to escape and nothing a lane's own text can inject into the sidebar. `laneChipsHtml` still runs its
// text through the caller's `escHtml`, exactly like every other renderer in this module.
//
// The INPUT is the lane's payload value, in any of the shapes the client holds:
// the server board's lane row (`{open_questions:[{blocking,state}], approval:{tier}, remote:{…}}`), the
// Session payload program object (`{question:{state,blocking}, approval:{tier}}` — the fields
// lib/program/payload-program.js stamps — plus camelCase aliases), or a session row carrying one of
// those under `program` / `meta.program`.
//
// WIRED: lib/program/payload-program.js carries `question`/`approval` on every TL lane row of
// a sessions payload, and public/index.html's `_activeSessionRowHtml` renders `laneChipsHtml` on the
// lane row it draws, so the sidebar chip is the server's own truth.

// The five strings, verbatim, as the module's own constants.
const LANE_CHIP_TEXT = Object.freeze({
  proceeding: 'asks EM · proceeding',
  blocked: 'asks EM · blocked',
  escalated: 'waiting on you',
  approvalEm: 'approval · EM',
  approvalOwner: 'approval · you',
  deliveryBlocked: 'no card was raised — the lane must re-request',
});

// Fixed tooltips (module literals for the same reason as the texts).
const LANE_CHIP_TITLE = Object.freeze({
  proceeding: 'Open question — the EM is answering; this lane is proceeding on its default',
  blocked: 'Blocking question — this lane is stopped until the EM answers',
  escalated: 'Escalated — waiting on you',
  approvalEm: 'Pending lane approval — waiting on the EM',
  approvalOwner: 'Pending lane approval — waiting on you',
  deliveryBlocked: 'No approval card was raised — the lane must re-request',
});

// The machine chip's fixed tooltips, one per state. The chip TEXT is the
// machine name (server-supplied, escaped); only the tooltip is a module literal here.
const MACHINE_CHIP_TITLE = Object.freeze({
  ok: 'This lane is running on another machine',
  machine_unreachable: 'This lane runs on another machine that is not answering',
  machine_unknown: 'This lane runs on a machine this hub does not know',
});

// The ONE label policy (`CTMMachineLabel.nameOf`), resolved the dual-runtime way — the browser's
// global (public/js/core/machine-owner-label.js sets `window.CTMMachineLabel`), else the sibling module.
function _machineLabelLib() {
  if (typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel) return CTMMachineLabel;
  if (typeof require === 'function') {
    try { return require('./machine-owner-label.js'); } catch { return null; }
  }
  return null;
}

// A question row with no `state` at all is OPEN (the board's own open_questions rows carry none); the
// ledger's other statuses (answered / defaulted / withdrawn — lib/storage/program-store.js
// QUESTION_STATES) are questions the EM no longer owes an answer to, so they draw no chip.
function _questionStateOf(question) {
  const raw = question && question.state;
  const state = raw === undefined || raw === null || raw === '' ? 'open' : String(raw).toLowerCase();
  if (state === 'escalated' || (question && question.escalated === true)) return 'escalated';
  if (state === 'open') return 'open';
  return 'settled';
}

/** The lane payload value behind any of the client's row shapes (never throws, null for a non-object). */
function _lanePayloadOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.program && typeof value.program === 'object' && !Array.isArray(value.program)) return value.program;
  const meta = value.meta && typeof value.meta === 'object' ? value.meta : null;
  if (meta && meta.program && typeof meta.program === 'object' && !Array.isArray(meta.program)) return meta.program;
  return value;
}

/** PURE. At most ONE question chip per lane: escalated > blocked > proceeding, else null.
 * The list shapes are the board's own `open_questions` (and camelCase/`questions` aliases); the
 * Payload carries the ONE most urgent row instead, as `question` (`{state, blocking}`). */
function laneQuestionChip(value) {
  const lane = _lanePayloadOf(value);
  if (!lane) return null;
  const one = lane.question;
  const questions = (one && typeof one === 'object' && !Array.isArray(one)) ? [one]
    : [lane.open_questions, lane.openQuestions, lane.questions]
      .find((list) => Array.isArray(list)) || [];
  let open = false;
  let blocked = false;
  for (const question of questions) {
    if (!question || typeof question !== 'object') continue;
    const state = _questionStateOf(question);
    if (state === 'escalated') return _laneChip('question', 'escalated');
    if (state !== 'open') continue;
    open = true;
    if (question.blocking === true) blocked = true;
  }
  if (blocked) return _laneChip('question', 'blocked');
  return open ? _laneChip('question', 'proceeding') : null;
}

// The tier as `'em'`/`'owner'`/`''`: the board's `approval.tier` object, else a bare
// `approval`/`approval_tier`/`approvalTier` string. Anything else (including `auto`) is ''.
function _approvalTierOf(lane) {
  const raw = lane.approval;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return String(raw.tier || '').toLowerCase();
  if (typeof raw === 'string') return raw.toLowerCase();
  const flat = lane.approval_tier !== undefined ? lane.approval_tier : lane.approvalTier;
  return String(flat === undefined || flat === null ? '' : flat).toLowerCase();
}

/** Does the lane's approval OBJECT carry an `approval_id` (`approvalId`) that is the empty
 * string? Only an object with the property present counts — a bare tier string, or an object that
 * omits the id, is an ordinary approval and keeps its tier chip. */
function _approvalIdIsEmpty(lane) {
  const raw = lane.approval;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const id = Object.prototype.hasOwnProperty.call(raw, 'approval_id') ? raw.approval_id
    : (Object.prototype.hasOwnProperty.call(raw, 'approvalId') ? raw.approvalId : undefined);
  return id !== undefined && String(id) === '';
}

/** PURE. The lane's pending approval tier, else null ('auto'/unknown draw no chip). An
 * approval OBJECT whose `approval_id` (`approvalId`) is the empty string is a lane waiting on
 * approval with NO card raised (`lib/program/events-wiring.js` notes the tier alone) — that is a
 * delivery block, never an owner/EM approval, so it renders `delivery_blocked`. */
function laneApprovalChip(value) {
  const lane = _lanePayloadOf(value);
  if (!lane) return null;
  if (_approvalIdIsEmpty(lane)) return _laneChip('approval', 'delivery_blocked');
  const tier = _approvalTierOf(lane);
  if (tier === 'em') return _laneChip('approval', 'em');
  if (tier === 'owner') return _laneChip('approval', 'owner');
  return null;
}

/** PURE. The machine a REMOTE lane runs on, as a chip — or null for a local
 * lane (and for an adopted one), whose row carries no `remote` block. The label is the machine NAME
 * (`remote.machine_name`, resolved through `CTMMachineLabel.nameOf(remote, '')`) and never an id, so a
 * lane whose row names no machine draws no chip. The STATE mirrors the board's own machine badges
 * (`stage.badge`: `machine_unreachable` / `machine_unknown`), and — with no badge — a durable
 * `remote.state:'unknown'` (the partition verdict lib/program/lane-remote-lifecycle.js writes) reads
 * `machine_unreachable`; a lane whose box last answered reads `ok`. */
function laneMachineChip(value) {
  const lane = _lanePayloadOf(value);
  if (!lane) return null;
  const remote = lane.remote && typeof lane.remote === 'object' && !Array.isArray(lane.remote) ? lane.remote : null;
  if (!remote) return null;
  // Only a LAUNCH is remote: the board's block always carries `origin:'launched'` (`laneRemoteOf`), and an
  // ADOPTED lane ('joined') is not a machine this hub put a process on. An absent `origin` keeps the chip
  // (an older payload that predates the key must not lose its machine).
  if (remote.origin != null && String(remote.origin) !== 'launched') return null;
  const lib = _machineLabelLib();
  const name = String(lib ? lib.nameOf(remote, '') : (remote.machine_name || '')).trim();
  if (!name) return null; // no machine NAME on the row -> no chip (never fall back to an id)
  const badge = lane.stage && typeof lane.stage === 'object' ? String(lane.stage.badge || '') : '';
  const state = badge === 'machine_unreachable' || badge === 'machine_unknown'
    ? badge
    : (String(remote.state || '') === 'unknown' ? 'machine_unreachable' : 'ok');
  return {
    kind: 'machine',
    state: state,
    text: name,
    title: MACHINE_CHIP_TITLE[state],
    cls: 'session-lifecycle-chip program-lane-chip machine ' + state,
  };
}

/** PURE: the lane's chips in reading order — the machine first, then the question, then the
 * approval. */
function laneChips(value) {
  const chips = [];
  const machine = laneMachineChip(value);
  if (machine) chips.push(machine);
  const question = laneQuestionChip(value);
  if (question) chips.push(question);
  const approval = laneApprovalChip(value);
  if (approval) chips.push(approval);
  return chips;
}

// The one descriptor shape both derivations return. `cls` reuses the row chips' existing box
// (`.session-lifecycle-chip`) and adds the hook + state the CSS colours (public/css/app.css).
function _laneChip(kind, state) {
  const key = kind === 'approval'
    ? (state === 'owner' ? 'approvalOwner' : (state === 'delivery_blocked' ? 'deliveryBlocked' : 'approvalEm'))
    : state;
  return {
    kind: kind,
    state: state,
    text: LANE_CHIP_TEXT[key],
    title: LANE_CHIP_TITLE[key],
    cls: 'session-lifecycle-chip program-lane-chip ' + kind + ' ' + state,
  };
}

/**
 * The chips as markup for a lane row: one `<span>` per chip, `data-lane-chip` naming it. The text and
 * the tooltip are module constants (`laneChips`), so this never renders a server string; the caller's
 * `escHtml`/`esc` is still the one escaper, as everywhere else in this module. Returns '' when the
 * lane has neither chip. Never throws.
 */
function laneChipsHtml(value, h) {
  const esc = _esc(h);
  return laneChips(value).map((chip) => '<span class="' + esc(chip.cls) + '" data-lane-chip="'
    + esc(chip.kind) + '" data-lane-chip-state="' + esc(chip.state) + '" title="' + esc(chip.title) + '">'
    + esc(chip.text) + '</span>').join('');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    programRowLabel, relabelProgramRowHtml, PROGRAM_ROW_TITLE_CLASSES,
    recentProgramModel, recentProgramRowsHtml, phoneProgramModel, phoneProgramRowsHtml,
    // The Recent list's user-group layer. Deliberately NOT on the
    // `@provides` line above -- tests/program-groups.test.js pins that line by its exact bytes, and the
    // same convention already covers the spend derivations (see the file header).
    recentGroupModel,
    // The phone program head's DOOR id helper. Deliberately NOT on the `@provides`
    // line above (tests/program-groups.test.js pins that line by its exact bytes), the same convention
    // the spend derivations and `recentGroupModel` already follow.
    _phoneProgramEmId,
    // The phone's program-rollup
    // overlay. Deliberately NOT on the `@provides` line above -- tests/program-groups.test.js pins that
    // line by its exact bytes (the same convention `recentGroupModel`, `_phoneProgramEmId` and the spend
    // derivations already follow); public/m/app.js reads them as page globals.
    stampProgramRowDisplay, programDisplayBucket,
    LANE_CHIP_TEXT, LANE_CHIP_TITLE,
    laneQuestionChip, laneApprovalChip, laneChips, laneChipsHtml,
    // The remote lane's machine chip. Deliberately NOT on the `@provides` line
    // above (tests/program-groups.test.js pins that line by its exact bytes) -- the same convention
    // LANE_CHIP_TEXT and the spend derivations already follow; it is reached in the browser THROUGH
    // `laneChips`/`laneChipsHtml`, which render it on every remote lane row.
    MACHINE_CHIP_TITLE, laneMachineChip,
    // The spend text/markup derivations.
    SPEND_WINDOW_TEXT, spendTextOf, programSpendText, laneSpendText, spendHtml,
  };
}
