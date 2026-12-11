//@provides: groupByUserGroup, userGroupHeadHtml, groupPinButtonHtml, userGroupExpanded, userGroupNameMatches, GROUP_HEAD_PREFIX
// The user-group grouping and the ONE group head.
// A "group" is a durable row the server stamps onto every Active row
// of a member (lib/session-group-stamp.js) as `row.group = {id, name, pinned, position, kind:'user'}`;
// this module owns only the CLIENT rule -- which rows belong to which group, and how one group head is
// drawn. Placement, depth and collapse flags are the tree model's job (active-session-tree.js).
//
// It mirrors public/js/core/program-groups.js deliberately: same dual-runtime shape (browser globals,
// plus module.exports for tests), same "one rule, no DOM, no module state" contract, same pass-through
// of the caller's readers. The tree resolves it the same dual-runtime way it resolves the program and
// service rules, so the sidebar, the tests and any future screen cannot drift.
//
// A PROGRAM is a member as one unit (its EM session is the member key), and a lane is never a
// member -- so the deepest tree is group -> program -> lane. That nesting is built by the tree; this
// module only groups the rows the caller hands it.
//
// A grouped session's pin is the GROUP's pin (`row.group.pinned`); the group head is the one
// place a member's pin is drawn or flipped, and a member row draws none.
//
// No DOM, no module state, no re-sorting after the fact. Dual browser/node (worker-tree.js pattern).

// The keyed-patch unit key of a group head. `_patchKeyedSessionList` keys every unit by its
// own string, so the head keeps its DOM node (and any open rename editor inside it) across a re-render.
const GROUP_HEAD_PREFIX = 'group-head:';

// The `active_pin_order` entry a pinned group occupies -- the entry the CLIENT writes at the
// transferred member's index (one id, no nesting). Kept beside the head prefix so the two client keys
// travel together.
const GROUP_PIN_PREFIX = 'group:';

function _str(value) {
  return value == null ? '' : String(value);
}

// A row's own session id, across the payload shapes the screens use.
function _rowId(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.id != null ? row.id : (row.sessionId != null ? row.sessionId : row.ctmSessionId);
  return _str(raw).trim();
}

// The extra attributes a caller may put on the head's wrapper -- the service
// head keeps the three `data-service-*` names the sidebar has always carried. Key and value alike go
// through the caller's own `escHtml`: nothing here is interpolated raw. A `false`/`null`/`undefined`
// value is simply not drawn.
function _attrsHtml(attrs, esc) {
  if (!attrs || typeof attrs !== 'object') return '';
  let out = '';
  for (const name of Object.keys(attrs)) {
    const value = attrs[name];
    if (value === undefined || value === null || value === false) continue;
    out += ' ' + esc(name) + '="' + esc(value) + '"';
  }
  return out;
}

// The membership stamp, read the way every other row field is: under `.meta`, else on the row.
function _rowGroup(row) {
  if (!row || typeof row !== 'object') return null;
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : null;
  const value = (meta && meta.group) || row.group;
  return value && typeof value === 'object' ? value : null;
}

/**
 * Groups the caller's rows by their own `group` stamp, in first-appearance order, preserving
 * the caller's row order inside each group (the caller re-sorts by `position` -- this rule never
 * reorders work, exactly like `groupByProgram`).
 *
 * @param {Array<object>} rows flat, already-ordered session rows.
 * @param {{idOf?: Function, groupOf?: Function}} [opts] the two readers; a screen whose rows are
 *   wrappers names them here (the tree passes its normalized rows' own `id`/`group`).
 * @returns {{groups: Array<{id: string, name: string, pinned: boolean, kind: string, members: Array<object>}>,
 *            rest: Array<object>}} `groups` holds only rows that carry a group; `rest` is every other
 *   row, in its ORIGINAL order (so the program rule runs over it unchanged).
 */
function groupByUserGroup(rows, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(rows) ? rows.slice() : Array.from(rows || []);
  const idOf = typeof options.idOf === 'function' ? options.idOf : _rowId;
  const groupOf = typeof options.groupOf === 'function' ? options.groupOf : _rowGroup;

  const byId = new Map();
  const order = [];
  const rest = [];
  for (const row of list) {
    const group = groupOf(row);
    const id = group ? _str(group.id).trim() : '';
    if (!group || !id) { rest.push(row); continue; }
    if (!byId.has(id)) {
      byId.set(id, {
        id: id,
        name: group.name == null ? id : _str(group.name),
        pinned: group.pinned === true,
        kind: _str(group.kind) || 'user',
        members: [],
      });
      order.push(id);
    }
    byId.get(id).members.push(row);
  }
  return { groups: order.map((id) => byId.get(id)), rest: rest };
}

/**
 * The membership stamp of ANY
 * client row, exported because the phone's cards carry it directly (`card.group`, stamped by
 * lib/session-standup.js -> lib/program/payload-program.js#annotateProgramRows) exactly as the
 * desktop rows do. One reader, so the two screens cannot disagree about which rows are members.
 */
function rowGroupStamp(row) {
  return _rowGroup(row);
}

/**
 * The rollup COUNTS of one group's members: the "N sessions · k needs you ·
 * j running". `bucketOf(row)` names a member's bucket -- the phone passes its own bucket reader
 * (`card.bucket`, SessionHomeBuckets), the desktop tree passes its normalized rows -- and BOTH
 * spellings of the needs-you bucket (`needs_you` on the phone, `waiting` in the tree model) count as
 * "needs you", so the one chip text below is right on either screen. Never throws.
 */
function groupRollupCounts(members, bucketOf) {
  const list = Array.isArray(members) ? members : [];
  const read = typeof bucketOf === 'function' ? bucketOf : null;
  const counts = { sessions: list.length, running: 0, waiting: 0 };
  for (const row of list) {
    const bucket = _str(read ? read(row) : (row && row.bucket));
    if (bucket === 'running') counts.running += 1;
    else if (bucket === 'waiting' || bucket === 'needs_you') counts.waiting += 1;
  }
  return counts;
}

/**
 * The ONE rollup chip TEXT, as plain text (no markup, no handler -- the phone wraps it in its own
 * `<summary>`, where the native disclosure already carries the arrow): "N sessions · k needs you ·
 * j running", needs-you before running, the spelling `containerChipHtml` writes on the desktop head
 * (public/js/core/active-session-tree.js#USER_GROUP_CHIP_OPTIONS). Never throws.
 */
function groupChipText(counts) {
  const c = counts && typeof counts === 'object' ? counts : {};
  const sessions = Math.max(0, Math.floor(Number(c.sessions) || 0));
  const waiting = Math.max(0, Math.floor(Number(c.waiting) || 0));
  const running = Math.max(0, Math.floor(Number(c.running) || 0));
  let text = sessions + ' session' + (sessions === 1 ? '' : 's');
  if (waiting > 0) text += ' · ' + waiting + ' needs you';
  if (running > 0) text += ' · ' + running + ' running';
  return text;
}

/**
 * The group's ROLLUP bucket, as the phone's own vocabulary (`needs_you` / `running` / `recent`):
 * needs-you wins outright, then running, else the quiet bucket -- the precedence, applied to a
 * `data-status-bucket` the CSS and the tests can read. Never throws.
 */
function groupRollupBucket(counts) {
  const c = counts && typeof counts === 'object' ? counts : {};
  if (Math.max(0, Math.floor(Number(c.waiting) || 0)) > 0) return 'needs_you';
  if (Math.max(0, Math.floor(Number(c.running) || 0)) > 0) return 'running';
  return 'recent';
}

/**
 * The disclosure state of one group. The default is COLLAPSED (the same default SA programs
 * already have; a group opens once at creation and is stored `true` from then on). The pref therefore
 * stores only the OPEN groups, and while a filter is active every group is shown expanded and the
 * stored pref is not consulted. Never throws.
 */
function userGroupExpanded(expandedMap, groupId, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.filtering === true) return true;
  if (!expandedMap || typeof expandedMap !== 'object') return false;
  const explicit = expandedMap[_str(groupId)];
  return typeof explicit === 'boolean' ? explicit : false;
}

/**
 * "A group-name match shows all its members": the search predicate the Active list ORs into its
 * per-row match, so a query that names the group keeps the rows that do not carry the words
 * themselves. Both sides are trimmed and lowercased; an empty query never matches. Never throws.
 */
function userGroupNameMatches(name, query) {
  const needle = _str(query).trim().toLowerCase();
  if (!needle) return false;
  return _str(name).toLowerCase().indexOf(needle) !== -1;
}

// The group head's OWN icon -- an
// outline folder, drawn in the very slot a session row gives its agent glyph (`session-icon-slot`, the
// page's one 24px column) so the group name lines up with every ungrouped row's title. It is a
// plain `<span>` (never a button), so the row-wide drag handle still arms on it. `currentColor` only:
// the colour is the `.group-icon` rule's job (public/css/session-pin.css). OPEN when the group is
// expanded, CLOSED when it is collapsed, so the glyph states the disclosure the chip already shows.
function _groupIconHtml(expanded) {
  // Both paths are 24-unit Lucide outlines, rendered at 14px -- the provider glyph's own size.
  const path = expanded === true
    ? '<path d="M6 14l1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2"/>'
    : '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>';
  return '<span class="group-icon session-icon-slot" aria-hidden="true">'
    + '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"'
    + ' stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false">'
    + path
    + '</svg></span>';
}

// One pin control, drawn on the group head only. Its glyph is inline SVG (no icon font, no fetch).
// Exported so the Recent list's group head
// (`_recentGroupHtml`, public/js/core/program-group-render.js) draws the SAME control -- one pin
// implementation, so the two lists cannot drift. `toggleGroupPin` is the page's own entry point
// (public/js/session-group-actions.js), read lazily by the inline handler exactly as the Active head does.
function groupPinButtonHtml(id, name, pinned, esc, js) {
  const title = pinned ? 'Unpin group' : 'Pin group';
  const label = title + ' ' + (name || id);
  return '<button type="button" class="session-pin group-pin' + (pinned ? ' pinned' : '') + '"'
    + ' data-group-pin="' + esc(id) + '" aria-pressed="' + (pinned ? 'true' : 'false') + '"'
    + ' aria-label="' + esc(label) + '" title="' + esc(title) + '"'
    + ' onclick="toggleGroupPin(\'' + js(id) + '\', event)">'
    + '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">'
    + '<path d="M6 1h4l-.7 4.3 2.7 2.4v1.6H8.7V15L8 16l-.7-1V9.3H4V7.7l2.7-2.4L6 1z"/>'
    + '</svg></button>';
}

/**
 * The ONE group head: a `role="treeitem"` row carrying the folder icon, the group name, the pin
 * control, the rollup chip and the × close, wrapped in the same `.session-group` node every other root
 * draws (so `_patchKeyedSessionList` reuses its DOM node and an open rename editor survives a re-render).
 *
 * `h` is `{escHtml, jsArg, expanded, chipHtml, labelHtml}`: the caller's escapers (as everywhere else
 * here), the disclosure state, the rollup chip markup (the tree builds it -- see
 * `containerChipHtml` in active-session-tree.js, which this head shares with the program head) and,
 * when a filter is active, the pre-highlighted label. Every dynamic value goes through the caller's
 * `escHtml`/`jsArg`; nothing here is interpolated raw. Never throws, never touches the DOM.
 *
 * A `kind:'system'` group is not renamable and not closable: it draws no double-click
 * editor, no × and no pin -- the reaper owns its lifetime.
 *
 * The merge-queue / fleet-sync SERVICE
 * heads render through this same head as `kind:'system'` groups, so `h` may also name what differs
 * between the two callers -- `headClass` / `rowClass` (the class lists, module literals, never
 * interpolated), `summary` (the row's `title`; the service head keeps the queue numbers it has always
 * shown instead of "N sessions") and `dataAttrs` (extra wrapper attributes, escaped here). Every
 * default reproduces the user-group head byte for byte.
 */
function userGroupHeadHtml(root, h) {
  const helpers = h && typeof h === 'object' ? h : {};
  const esc = typeof helpers.escHtml === 'function' ? helpers.escHtml : _str;
  const js = typeof helpers.jsArg === 'function' ? helpers.jsArg : esc;
  const r = root && typeof root === 'object' ? root : {};
  const id = _str(r.groupId != null ? r.groupId : r.id);
  const name = r.name == null ? '' : _str(r.name);
  const display = name || id;
  const system = _str(r.groupKind || r.kind) === 'system';
  const expanded = helpers.expanded !== false;
  const label = typeof helpers.labelHtml === 'string' ? helpers.labelHtml : esc(display);
  const chip = typeof helpers.chipHtml === 'string' ? helpers.chipHtml : '';
  const counts = r.counts && typeof r.counts === 'object' ? r.counts : {};
  const sessions = Math.max(0, Math.floor(Number(counts.sessions) || 0));
  const summary = typeof helpers.summary === 'string' ? helpers.summary : sessions + ' session' + (sessions === 1 ? '' : 's');
  const labelAttrs = system ? '' : ' ondblclick="startGroupNameEdit(\'' + js(id) + '\', event)" title="Double-click to rename"';
  // A PINNED user group
  // head carries the very grip a pinned session row carries, keyed `group:<id>`, in the row's own column
  // (between the dot and the icon slot). The builder is the caller's (`h.gripHtml`), so this module stays
  // DOM-free and the Recent head -- whose pins are stars, not this order -- simply passes none.
  const grip = system || r.pinned !== true || typeof helpers.gripHtml !== 'function'
    ? '' : _str(helpers.gripHtml(GROUP_PIN_PREFIX + id, display, true));
  const pin = system ? '' : groupPinButtonHtml(id, name, r.pinned === true, esc, js);
  const close = system ? '' : '<button type="button" class="close-btn group-close-btn" data-group-close="' + esc(id) + '"'
    + ' title="Close group ' + esc(display) + '" aria-label="Close group ' + esc(display) + '">&times;</button>';
  // The two class lists are caller-supplied module literals (never a dynamic value), so they are
  // interpolated as they stand; every value that comes off a row goes through `esc`.
  const headClass = _str(helpers.headClass).trim() || 'session-group program-head group-head';
  const rowClass = _str(helpers.rowClass).trim() || 'session-item program-head group-head';
  const open = '<div class="' + headClass + '" data-group-id="' + esc(id) + '"' + _attrsHtml(helpers.dataAttrs, esc) + '>';
  const row = '<div class="' + rowClass + '" data-group-id="' + esc(id) + '" data-depth="0"'
    + ' role="treeitem" aria-level="1" aria-expanded="' + (expanded ? 'true' : 'false') + '"'
    + ' aria-controls="group-members-' + esc(id) + '"'
    + ' data-status-bucket="' + esc(_str(r.rollup || 'idle')) + '" title="' + esc(summary) + '">';
  // The head's column order is the ROW's -- dot, the one 24px icon
  // column, then the label -- and only then the head's own controls (the pin, the rollup chip, the ×),
  // so the group name starts at the same x as every ungrouped row's title and the pin reads as a
  // trailing control instead of a broken agent glyph. The pin keeps every attribute it had; it moved,
  // it did not change (the drag ignore list, public/js/session-pin-order-ui.js#GROUP_DRAG_IGNORE, keys
  // off its `.session-pin` class and its own `<button>` tag, and the icon is not on that list).
  return open + row
    + '<span class="dot"></span>'
    + grip
    + _groupIconHtml(expanded)
    + '<span class="label group-label"' + labelAttrs + '>' + label + '</span>'
    + pin
    + chip
    + close
    + '</div></div>';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    groupByUserGroup, userGroupHeadHtml, groupPinButtonHtml, userGroupExpanded, userGroupNameMatches,
    // The reader and the rollup the phone's group layer uses -- the same rule, read by
    // a second screen rather than re-implemented.
    rowGroupStamp, groupRollupCounts, groupChipText, groupRollupBucket,
    GROUP_HEAD_PREFIX, GROUP_PIN_PREFIX,
  };
}
