'use strict';

// @test-inputs: ../public/js/core/program-group-render.js ../public/js/core/user-groups.js ../public/js/core/session-group-menu.js ../public/js/core/active-session-tree.js ../public/index.html ../public/js/index/

// The Recent
// sessions list's USER-GROUP layer, the Recent row's context menu, and the wiring that makes one group
// appear in BOTH lists.
//
// The pieces under test are the shipped sources, never copies:
//   * the grouping RULE and the ONE pin control -- public/js/core/user-groups.js (reused);
//   * the Recent list's group DRAWING -- public/js/core/program-group-render.js (`recentGroupModel`,
//     `recentProgramRowsHtml`), which is also what the server search results run through;
//   * the non-drag menu builder -- public/js/core/session-group-menu.js (`recentItemsHtml`,
//     `openRecentRowMenu`), whose star item must reach the page's OWN `togglePinSession`;
//   * the Active half of the same group -- public/js/core/active-session-tree.js (the tree head), so
//     "the same group in both lists" is asserted against the two REAL renderers;
//   * public/index.html, SLICED not copied: `togglePinSession` (the /api/session/star writer the menu's
//     first item runs), `sessionItemHtml` (the Recent row template) and `onDataChanged` (the
//     `session-groups` re-fetch), each run in a vm sandbox with a DOM stub.
//
// Nothing here boots a server, a browser or a database.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const render = require('../public/js/core/program-group-render.js');
const groups = require('../public/js/core/user-groups.js');
const tree = require('../public/js/core/active-session-tree.js');
const { lineCount, indexHtmlCeiling } = require('./helpers/file-size-ceiling');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const INDEX_SOURCE = read('public', 'index.html');
const MENU_SOURCE = read('public', 'js', 'core', 'session-group-menu.js');

// public/index.html's ceiling is declared ONCE, in tests/helpers/file-size-ceiling.js, which reads
// lint/file-size-freeze.json -- the ledger ../../tools/file-size-lint.js enforces. The page once carried THREE
// independent pins (40166 here, 40167 in tests/user-groups.test.js, a ledger read elsewhere) and they drifted
// apart, so whichever test you read first told a different story about the same file. Read the ceiling from
// the helper; never pin a second number here, and never re-implement the line count.

// The page's own escaper (public/index.html#escHtml), pinned here as the caller's `escHtml`.
const escAll = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// --- payload helpers -------------------------------------------------------------------------------

// The server stamp (lib/session-group-stamp.js) — the SAME object on an Active row and on a
// closed Recent row, which is what makes one group appear in both lists.
const GROUP = (fields) => Object.assign(
  { id: 'g1', name: 'Release train', pinned: false, position: 0, kind: 'user' }, fields || {});

/** A closed Recent row: `/api/recent-sessions` answers `{sessionId, group?, program?}`. */
function recentRow(id, fields) {
  return Object.assign({ id: id, sessionId: id, program: null }, fields || {});
}
/** A grouped row: `position` is the server's `group.position`, overridable through `fields.group`. */
function grouped(id, position, fields) {
  const rest = Object.assign({}, fields || {});
  const stamp = Object.assign(GROUP({ position: position }), rest.group || {});
  delete rest.group;
  return recentRow(id, Object.assign(rest, { group: stamp }));
}

// The program row shapes tests/program-groups.test.js uses (groupByProgram's own payload).
const emRow = (id, fields) => recentRow(id, Object.assign({
  agentRole: '', program: { id: 'p1', label: 'oss', role: 'em', ticketId: null },
}, fields || {}));

const itemHtml = (row) => '<i class="recent-item" data-session-id="' + row.id + '">' + row.id + '</i>';
const opts = (extra) => Object.assign({ itemHtml: itemHtml, escHtml: escAll }, extra || {});

// The one pin control, sliced out of a rendered head so two renderers' controls can be compared byte
// for byte (ONE pin implementation, public/js/core/user-groups.js#groupPinButtonHtml).
function pinButtonOf(html) {
  const match = /<button type="button" class="session-pin group-pin[\s\S]*?<\/button>/.exec(String(html));
  return match ? match[0] : null;
}

// ==================================================================================================
// The Recent group (public/js/core/program-group-render.js)
// ==================================================================================================

test('a payload with no group stamp renders the pre-group bytes, unchanged', () => {
  // The two assertions tests/program-groups.test.js already makes, restated as the byte-identity
  // guard: the whole group layer is behind `model.groups.length`, so these bytes cannot move.
  assert.strictEqual(render.recentProgramRowsHtml([recentRow('a')], { itemHtml: (row) => '<i>' + row.id + '</i>' }),
    '<i>a</i>');
  assert.strictEqual(
    render.recentProgramRowsHtml([emRow('em'), recentRow('n1')], { itemHtml: (row) => '<i>' + row.id + '</i>', escHtml: escAll }),
    '<details class="recent-program" data-program-id="p1" data-program-label="oss" open>'
    + '<summary class="recent-program-summary"><span class="program-sep-glyph" aria-hidden="true">◆</span>'
    + '<span class="program-sep-label" title="oss">oss</span></summary><i>em</i></details><i>n1</i>');
  assert.ok(!render.recentProgramRowsHtml([emRow('em')], opts()).includes('recent-group'),
    'no group markup without a group stamp');
});

test('one details.recent-group[data-group-id] with the head (name, pin, Ungroup) and both rows', () => {
  // the fixture only needs the members drawn, so it names the group open (an absent id is collapsed now).
  const html = render.recentProgramRowsHtml([grouped('b', 1), grouped('a', 0)], opts({ groupExpandedMap: { g1: true } }));

  assert.strictEqual(html.split('<details class="recent-group"').length - 1, 1, 'exactly ONE group node');
  assert.strictEqual(html,
    '<details class="recent-group" data-group-id="g1" open>'
    + '<summary class="recent-group-summary">'
    + '<span class="recent-group-name" title="Release train">Release train</span>'
    + '<span class="recent-group-count">2</span>'
    + '<span class="recent-group-pin" onclick="event.stopPropagation()">'
    + '<button type="button" class="session-pin group-pin" data-group-pin="g1" aria-pressed="false"'
    + ' aria-label="Pin group Release train" title="Pin group" onclick="toggleGroupPin(\'g1\', event)">'
    + '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">'
    + '<path d="M6 1h4l-.7 4.3 2.7 2.4v1.6H8.7V15L8 16l-.7-1V9.3H4V7.7l2.7-2.4L6 1z"/></svg></button></span>'
    + '<button type="button" class="recent-group-ungroup" data-group-ungroup="g1"'
    + ' title="Ungroup Release train" aria-label="Ungroup Release train"'
    + ' onclick="event.preventDefault();event.stopPropagation();ungroup(\'g1\')">Ungroup</button>'
    + '</summary>'
    + '<i class="recent-item" data-session-id="a">a</i>'
    + '<i class="recent-item" data-session-id="b">b</i>'
    + '</details>');

  // The members are ordered by the server's `position`, not by the payload's order.
  assert.ok(html.indexOf('data-session-id="a"') < html.indexOf('data-session-id="b"'),
    'position 0 draws first even though the payload arrived b, a');
});

test('the Recent group reads the SAME `group_expanded` pref as the Active list', () => {
  const rows = [grouped('a', 0)];
  const open = /^<details class="recent-group" data-group-id="g1" open>/.test(render.recentProgramRowsHtml(rows, opts()));
  assert.strictEqual(open, false, 'default COLLAPSED: groups stay collapsed');
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: {} })),
    /^<details class="recent-group" data-group-id="g1">/, 'no stored value is collapsed, not expanded');
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: { g1: true } })),
    /^<details class="recent-group" data-group-id="g1" open>/, 'the stored open group is the deviation that expands');
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: { g1: false } })),
    /^<details class="recent-group" data-group-id="g1">/, 'a stored close keeps it collapsed');
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: {}, filtering: true })),
    /^<details class="recent-group" data-group-id="g1" open>/, 'filtering force-expands, as Active does');
  // the pre-group alias keeps working for a caller that passes it under the other name
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpanded: { g1: true } })),
    /^<details class="recent-group" data-group-id="g1" open>/);
});

test('a pinned group is hoisted above the program block; unpinned groups follow it', () => {
  const html = render.recentProgramRowsHtml([
    emRow('em'),                                        // the program block
    grouped('u1', 0, { group: { id: 'gu', name: 'Chores' } }),
    grouped('p1', 0, { group: { id: 'gp', name: 'Release train', pinned: true } }),
    recentRow('n1'),                                    // a loose recent row
  ], opts());

  const pinnedAt = html.indexOf('data-group-id="gp"');
  const programAt = html.indexOf('<details class="recent-program"');
  const looseAt = html.indexOf('data-session-id="n1"');
  const unpinnedAt = html.indexOf('data-group-id="gu"');
  assert.ok(pinnedAt > -1 && unpinnedAt > -1, 'both groups are drawn');
  assert.ok(pinnedAt < programAt, 'the pinned group sits at the top of Recent, where starred rows go today');
  assert.ok(programAt < looseAt, 'the program block keeps its own place');
  assert.ok(looseAt < unpinnedAt, 'an unpinned group is drawn after the program block and the loose rows');
});

test('a program member keeps its program block INSIDE its group', () => {
  // the fixture only needs the member drawn, so it names the group open.
  const html = render.recentProgramRowsHtml([emRow('em', { group: GROUP({ position: 0 }) })], opts({ groupExpandedMap: { g1: true } }));
  assert.match(html, /^<details class="recent-group" data-group-id="g1" open><summary class="recent-group-summary">/);
  assert.ok(html.indexOf('<details class="recent-program"') > html.indexOf('</summary>'),
    'the program block is the group body, not a sibling');
  assert.ok(html.endsWith('</details></details>'), 'the program block closes inside the group');
  assert.strictEqual(html.split('<details').length - 1, 2, 'one group, one program inside it');
});

test('the phone renders the user-group layer (superseding the earlier opt-out)', () => {
  // The phone once opted OUT of the desktop group layer; a later change supersedes that
  // — the phone renderer gains a group layer. A stamped card now draws under its group head,
  // and every card still renders -- exactly
  // once -- so nothing is swallowed.
  const card = (id, group) => Object.assign({ id: id, card: { program: null } }, group ? { group: group } : {});
  const list = [card('a', GROUP()), card('b')];
  const unit = (row) => '<div class="phone-card">' + row.id + '</div>';
  const html = render.phoneProgramRowsHtml(list, { itemHtml: unit, escHtml: escAll }).join('');

  assert.match(html, /<details class="phone-group"[^>]*data-group-id="g1"/, 'the phone draws the group head');
  assert.ok(html.indexOf('class="phone-group-body"') < html.indexOf('<div class="phone-card">a</div>'),
    'the stamped card rides INSIDE the group body');
  assert.ok(html.indexOf('</details>') > html.indexOf('<div class="phone-card">a</div>'), 'and the group closes after it');
  assert.match(html, /<div class="phone-card">b<\/div>/, 'the ungrouped card still renders');
  assert.strictEqual((html.match(/class="phone-card"/g) || []).length, 2, 'both cards, once each');
});

test('recentGroupModel is user-groups.js`s rule -- first-appearance order, rest untouched, never throws', () => {
  const model = render.recentGroupModel([grouped('a', 0), recentRow('x'), grouped('b', 0, { group: { id: 'g2', name: 'Second' } })]);
  assert.deepStrictEqual(model.groups.map((g) => [g.id, g.name, g.members.map((r) => r.id)]),
    [['g1', 'Release train', ['a']], ['g2', 'Second', ['b']]]);
  assert.deepStrictEqual(model.rest.map((r) => r.id), ['x']);
  assert.deepStrictEqual(render.recentGroupModel(null), { groups: [], rest: [] }, 'never throws');
  assert.deepStrictEqual(render.recentGroupModel([recentRow('a')]).groups, [], 'no stamp, no group');
  // The group layer runs FIRST, so `rest` is what the program rule then sees.
  const both = render.recentProgramModel([emRow('em', { group: GROUP() }), recentRow('n1')]);
  assert.deepStrictEqual(both.groups.map((g) => g.id), ['g1']);
  assert.deepStrictEqual(both.rest.map((r) => r.id), ['n1']);
});

// ==================================================================================================
// The SYSTEM group in Recent
// ==================================================================================================
//
// The stamp under test is the SERVER's (lib/oneoff/payload.js#oneoffReapedParentFor, covered in
// tests-integration/oneoff-service-tree.test.js); this half is the DRAWING rule: a row carrying
// `parentService` groups under its service head, "Merge queue · <target>" / "Fleet sync · <repo>",
// instead of being a loose row -- and that head is a `kind:'system'` group: no pin, no Ungroup
// (the reaper owns its close).

/** A reaped one-off attempt's Recent row: the server's parentService stamp, and nothing else new. */
function reapedRow(id, fields) {
  return recentRow(id, Object.assign({
    parentService: {
      kind: 'merge_queue', key: 'merge_queue:acme', label: 'Merge queue · main',
      machineLocal: true, target: 'main', counts: { running: 0, queued: 0, red: false, redTest: '' },
    },
  }, fields || {}));
}

test('a reaped attempt row groups under its "Merge queue · <target>" head, not as a loose row', () => {
  // the fixture only needs the members drawn, so it names the service head open.
  const html = render.recentProgramRowsHtml([
    reapedRow('red-fixer-1'), reapedRow('red-fixer-2'), recentRow('plain-1'),
  ], opts({ groupExpandedMap: { 'service-head:|merge_queue:acme': true } }));
  assert.strictEqual(html,
    '<i class="recent-item" data-session-id="plain-1">plain-1</i>'
    + '<details class="recent-group" data-group-id="service-head:|merge_queue:acme" open>'
    + '<summary class="recent-group-summary">'
    + '<span class="recent-group-name" title="Merge queue · main">Merge queue · main</span>'
    + '<span class="recent-group-count">2</span>'
    + '</summary>'
    + '<i class="recent-item" data-session-id="red-fixer-1">red-fixer-1</i>'
    + '<i class="recent-item" data-session-id="red-fixer-2">red-fixer-2</i>'
    + '</details>', 'the two attempts ride under ONE system head, the loose row keeps its place');
});

test('the system head is not pinnable, not ungroupable, and reads the SAME expand pref', () => {
  const rows = [reapedRow('red-fixer-1')];
  const open = render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: { 'service-head:|merge_queue:acme': true } }));
  assert.ok(!open.includes('data-group-pin'), 'system groups are not pinnable in v1');
  assert.ok(!open.includes('group-pin'), 'no pin control at all');
  assert.ok(!open.includes('data-group-ungroup'), 'no Ungroup -- the reaper owns its membership');
  assert.match(open, /^<details class="recent-group" data-group-id="service-head:\|merge_queue:acme" open>/,
    'the head is the first thing drawn -- nothing loose is left above it');
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: { 'service-head:|merge_queue:acme': false } })),
    /<details class="recent-group" data-group-id="service-head:\|merge_queue:acme">/,
    'the pref is keyed by the SERVICE key -- the very key the Active tree persists');
  // owner ruling: with nothing stored the system head is COLLAPSED like every other group.
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: {} })),
    /<details class="recent-group" data-group-id="service-head:\|merge_queue:acme">/,
    'an un-stored service group is collapsed (the new default)');
  assert.match(render.recentProgramRowsHtml(rows, opts({ groupExpandedMap: {}, filtering: true })),
    /<details class="recent-group" data-group-id="service-head:\|merge_queue:acme" open>/,
    'a filter force-expands it, the pref not consulted');
});

test('a fleet-sync attempt groups under "Fleet sync · <repo>", and a remote row under its own head', () => {
  const fleet = recentRow('resolver-1', {
    parentService: {
      kind: 'fleet_sync', key: 'fleet_sync:acme', label: 'Fleet sync · acme',
      machineLocal: true, target: 'acme', counts: { running: 0, queued: 0, red: false, redTest: '' },
    },
  });
  assert.match(render.recentProgramRowsHtml([fleet], opts()),
    /<span class="recent-group-name" title="Fleet sync · acme">Fleet sync · acme<\/span>/);
  // The head key carries the row's machine tag, so two boxes' queues never merge into one head.
  const remote = recentRow('resolver-2', {
    machine: 'machine-ffff',
    parentService: { kind: 'fleet_sync', key: 'fleet_sync:acme', label: 'Fleet sync · acme', machineLocal: true },
  });
  assert.match(render.recentProgramRowsHtml([remote], opts({ groupExpandedMap: { 'service-head:machine-ffff|fleet_sync:acme': true } })),
    /<details class="recent-group" data-group-id="service-head:machine-ffff\|fleet_sync:acme" open>/);
});

test('the system layer is behind the stamp -- no parentService, no group, byte-identical rows', () => {
  const plain = [recentRow('a'), recentRow('b')];
  assert.strictEqual(render.recentProgramRowsHtml(plain, opts()),
    '<i class="recent-item" data-session-id="a">a</i><i class="recent-item" data-session-id="b">b</i>');
  assert.deepStrictEqual(render.recentProgramModel(plain).groups, []);
  // order: a USER group wins the row it claimed, and only the unclaimed rows reach the system rule.
  const mixed = [recentRow('u1', { group: GROUP() }), reapedRow('red-fixer-1')];
  const model = render.recentProgramModel(mixed);
  assert.deepStrictEqual(model.groups.map((g) => [g.kind, g.id]), [['user', 'g1'], ['system', 'service-head:|merge_queue:acme']]);
  assert.deepStrictEqual(model.groups.map((g) => g.members.map((r) => r.id)), [['u1'], ['red-fixer-1']]);
  // The phone names its own `groupOf`, so the desktop system layer is switched off there.
  assert.deepStrictEqual(jsonable(render.phoneProgramRowsHtml([reapedRow('red-fixer-1')],
    { itemHtml: (row) => '<i>' + row.id + '</i>', escHtml: escAll, groupOf: () => null })),
    ['<i>red-fixer-1</i>'], 'a phone card carrying a stamp still draws as its own card');
});

test('every group value is escaped, and the Ungroup handler cannot break the markup', () => {
  const html = render.recentProgramRowsHtml(
    [recentRow('a', { group: GROUP({ id: 'g<1"', name: 'A & B \'quoted\'' }) })], opts());
  assert.match(html, /data-group-id="g&lt;1&quot;"/);
  assert.match(html, /<span class="recent-group-name" title="A &amp; B &#39;quoted&#39;">A &amp; B &#39;quoted&#39;<\/span>/);
  assert.match(html, /data-group-ungroup="g&lt;1&quot;"/);
  assert.match(html, /onclick="event\.preventDefault\(\);event\.stopPropagation\(\);ungroup\('g&lt;1&quot;'\)"/);
  assert.ok(!html.includes('g<1"'), 'the raw id never reaches the markup');
});

// ==================================================================================================
// The same group in Active and Recent
// ==================================================================================================

test('the same group id/name/pin reaches the Active head and the Recent details -- one pin, not two', () => {
  const stamp = GROUP();
  // Active: the live member's row carries the very same stamp.
  const active = tree.buildActiveSessionTree(
    [['a', { meta: { group: stamp, bucket: 'running', order: 0 } }]],
    { bucketOf: (id, s) => s.meta.bucket, compareRows: (x, y) => x[1].meta.order - y[1].meta.order });
  const units = tree.flattenActiveSessionTree(active, {
    rowHtml: (id) => '<r id="' + id + '">', escHtml: String, groupExpandedMap: {},
  });
  const head = units.find((unit) => unit.key === 'group-head:g1');
  assert.ok(head, 'the Active list draws the group head');

  // Recent: the closed member's row carries the same stamp (both lists carry it).
  const recent = render.recentProgramRowsHtml([recentRow('b', { group: stamp })], opts());

  assert.match(head.html, /data-group-id="g1"/);
  assert.match(recent, /data-group-id="g1"/);
  assert.ok(head.html.includes('Release train') && recent.includes('>Release train</span>'),
    'the same name is drawn by both lists');
  assert.strictEqual(pinButtonOf(recent), pinButtonOf(head.html),
    'the pin control is user-groups.js#groupPinButtonHtml in BOTH lists, byte for byte');
  assert.match(pinButtonOf(recent), /data-group-pin="g1" aria-pressed="false"/);
  assert.match(head.html, /data-group-close="g1"/, 'the Active head keeps the × the Recent head does not need');
});

test('a group write re-fetches /api/recent-sessions (one frame), and the rename is what the renderer then draws', async () => {
  // The page's own branch, run as shipped: exactly ONE re-fetch for the `session-groups` resource.
  const page = loadPage();
  page.sandbox.loadRecentSessions = () => { page.sandbox.calls.recent += 1; return Promise.resolve(); };
  runOnDataChanged(page);
  page.sandbox.onDataChanged({ resource: 'session-groups', action: 'changed', id: 'g1' });
  await flush();
  assert.strictEqual(page.sandbox.calls.recent, 1, 'ONE re-fetch of the Recent list');
  page.sandbox.onDataChanged({ resource: 'prompts', action: 'changed' });
  await flush();
  assert.strictEqual(page.sandbox.calls.recent, 1, 'and no re-fetch for an unrelated resource');

  // The frame itself: the renderer draws whatever the payload says, so the same id with the server's
  // new name is the rename, with the group identity (and the pin) untouched.
  const before = render.recentProgramRowsHtml([recentRow('b', { group: GROUP({ name: 'Release train' }) })], opts());
  const after = render.recentProgramRowsHtml([recentRow('b', { group: GROUP({ name: 'Renamed train' }) })], opts());
  assert.ok(before.includes('>Release train</span>') && after.includes('>Renamed train</span>'));
  assert.ok(pinButtonOf(before) && pinButtonOf(after), 'both heads draw the pin');
  assert.strictEqual(pinButtonOf(before).replace('Release train', 'X'), pinButtonOf(after).replace('Renamed train', 'X'),
    'the rename moves the name (and its label) and nothing else');
  assert.match(INDEX_SOURCE,
    /if \(r === 'session-groups' && typeof loadRecentSessions === 'function'\) loadRecentSessions\(\)\.catch\(\(err\) => \{ window\.console\?\.warn\?\.\('recent sessions refresh after a session-group write failed', err && err\.message\); \}\);/,
    'the subscription is in the page, not only in the test -- and its failure is REPORTed, not swallowed');
});

test('closing a Recent group writes the SAME `group_expanded` pref the Active list owns', () => {
  const page = loadPage();
  loadMenu(page);
  const listeners = page.dom.docListeners.toggle || [];
  assert.strictEqual(listeners.length, 1, 'ONE capture-phase listener owns the Recent disclosure');

  const details = page.dom.node('details');
  details.className = 'recent-group';
  details.setAttribute('data-group-id', 'g1');
  details.open = false;
  listeners[0]({ target: details });
  assert.deepStrictEqual(jsonable(page.sandbox._ctmState.groupExpanded), { g1: false }, 'the same map the Active list keeps is written');
  details.open = true;
  listeners[0]({ target: details });
  assert.deepStrictEqual(jsonable(page.sandbox._ctmState.groupExpanded), { g1: true });
  assert.deepStrictEqual(page.prefs.map((entry) => entry[0]), ['group_expanded', 'group_expanded']);
  assert.strictEqual(page.prefs[0][1], page.sandbox._ctmState.groupExpanded, 'the pref stores the page map itself');

  listeners[0]({ target: page.dom.node('details') }); // an unnamed details
  listeners[0]({ target: page.dom.node('div') });     // not a details at all
  assert.strictEqual(page.prefs.length, 2, 'nothing else writes the pref');
});

// ==================================================================================================
// The Recent row's menu (public/js/core/session-group-menu.js)
// ==================================================================================================

test('the Recent row template wires the menu, keeps the star fallback, and marks a member row', () => {
  const page = loadPage();
  const html = page.sandbox.sessionItemHtml({
    sessionId: 'b', project: '/workspace/x', group: GROUP(), starred: false,
  });
  assert.match(html, / class="recent-item"/);
  assert.match(html, /data-group-id="g1"/, 'the row carries its group stamp for the menu and the CSS');
  assert.match(html,
    /oncontextmenu="event\.preventDefault\(\);globalThis\.CTMSessionGroupMenu\?CTMSessionGroupMenu\.openRecentRowMenu\(event,'b'\):togglePinSession\('b'\)"/,
    'right-click opens the menu, and the old toggle stays as the no-JS fallback');
  // a row with no group writes no attribute at all (the pre-group bytes)
  const loose = page.sandbox.sessionItemHtml({ sessionId: 'c', project: '/workspace/x' });
  assert.ok(!loose.includes('data-group-id'), 'a loose row is byte-identical to before');
  // A row that carries a titleView exposes its TITLE_SOURCE_LABEL[source] as a hover tooltip /
  // aria-description; a row without one (an old payload) writes no label attribute at all.
  const titled = page.sandbox.sessionItemHtml({
    sessionId: 'd', project: '/workspace/x', titlePattern: 'Release train',
    titleView: { text: 'Release train', base: 'Release train', prefix: '', source: 'program', rank: 40, fallback: 'first prompt' },
  });
  assert.match(titled, /class="recent-msg-text" title="Named by the program" aria-description="Named by the program"/);
  assert.ok(!loose.includes('aria-description'), 'a row with no titleView writes no source label');
});

test('the menu`s FIRST item is Star/Unstar and it runs the page`s own /api/session/star writer', async () => {
  const page = loadPage();
  const menu = loadMenu(page);

  const items = itemsOf(menu.recentItemsHtml('b', { starred: false, machine: '', group: null }));
  assert.strictEqual(items[0].label, 'Star', 'the star is the first item, as a recent row`s right-click was');
  assert.match(items[0].onclick, /^CTMSessionGroupMenu\.toggleStar\('b'\)$/);

  await runItem(page, items[0].onclick);
  assert.strictEqual(page.requests.length, 1, 'exactly one request');
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session/star?token=tok', method: 'POST', body: { id: 'b', starred: true },
  }, 'the same endpoint and payload today`s right-click ran');
  assert.deepStrictEqual(jsonable(page.sandbox.pinnedSessionIds), ['b'], 'and the page`s own optimistic state moved');
  assert.strictEqual(page.sandbox.calls.filtered, 1, 'the row was re-rendered by the page, not by the menu');

  // already starred -> the item un-stars, through the very same function
  const unstar = itemsOf(menu.recentItemsHtml('b', { starred: true, machine: '', group: null }));
  assert.strictEqual(unstar[0].label, 'Unstar');
  await runItem(page, unstar[0].onclick);
  assert.deepStrictEqual(jsonable(page.requests[1]), {
    url: '/api/session/star?token=tok', method: 'POST', body: { id: 'b', starred: false },
  });
  assert.deepStrictEqual(jsonable(page.sandbox.pinnedSessionIds), []);
});

test('the group items follow the star -- ONE "Group with…", "Add to group…" only with a group, "Remove from group" only for a member', async () => {
  const page = loadPage();
  const menu = loadMenu(page);
  const picker = capturePicker(page);

  // The flat, 12-capped "Group with ▸" section is gone. What is left is ONE enabled item per
  // action (a picker opener), and nothing at all for an action with no target.
  const loose = itemsOf(menu.recentItemsHtml('b', { starred: false, machine: '', group: null }));
  assert.strictEqual(loose[0].label, 'Star', 'the star still leads');
  assert.strictEqual(loose[1].label, 'Group with…', 'then the ONE group item');
  assert.strictEqual(loose[1].open, 'group', 'which opens the picker');
  assert.strictEqual(loose[1].src, 'b', 'and names its own row');
  assert.strictEqual(loose[1].onclick, '', 'it carries no inline handler (ONE delegated click listener)');
  assert.strictEqual(loose.filter((i) => i.label === 'Group with ▸').length, 0, 'the inert section label is gone');
  assert.strictEqual(loose.filter((i) => i.open === 'join').length, 1, 'the group list is non-empty here, so "Add to group…" is offered');
  assert.strictEqual(loose.some((i) => i.label === 'Release train'), false, 'the group is NOT pre-rendered as a flat item');
  assert.strictEqual(loose.some((i) => i.label === 'Remove from group'), false, 'a loose row is in no group');

  // The menu is a second PATH, never a second implementation -- the picker calls the very entry
  // point the gesture calls (public/js/session-group-actions.js), with the same member ref. The
  // request those writers send is asserted in tests/user-groups.test.js, so this file asserts the
  // delegation itself. The local machine is the empty-machine shorthand -- `_normalizeMembers`
  // rewrites it to this CTM's own instance id server-side, so `{id, machine:''}` IS `{id}`.
  clickOpener(page, loose[1]);
  assert.strictEqual(picker.opts.initialTab, 'group', 'the item decides the tab');
  const groupRows = (await picker.opts.tabs[0].loadRows()).groups[0].rows;
  assert.deepStrictEqual(jsonable(groupRows.map((r) => r.data.id)), ['c'], 'the row`s own candidates, minus itself');
  await picker.opts.tabs[0].onApply(groupRows[0]);
  await flush();
  assert.deepStrictEqual(jsonable(page.groupCalls), [['create', { id: 'b', machine: '' }, { id: 'c', machine: '' }]],
    'the picker runs the same writer, with the same member ref, as the gesture');

  const member = itemsOf(menu.recentItemsHtml('b', { starred: false, machine: '', group: GROUP() }));
  const leave = member.find((i) => i.label === 'Remove from group');
  assert.ok(leave, 'a member row offers it');
  assert.match(leave.onclick, /^CTMSessionGroupMenu\.leaveGroupRow\('b',''\)$/);
  await runItem(page, leave.onclick);
  await flush();
  assert.deepStrictEqual(jsonable(page.groupCalls[1]), ['remove', { id: 'b', machine: '' }]);

  // The join item's own picker: the group list, and the join writer.
  clickOpener(page, loose.find((i) => i.open === 'join'));
  assert.strictEqual(picker.opts.initialTab, 'join');
  const joinRows = (await picker.opts.tabs[1].loadRows()).groups[0].rows;
  assert.deepStrictEqual(jsonable(joinRows.map((r) => [r.data.id, r.label])), [['g1', 'Release train']], 'the picker lists the groups');
  await picker.opts.tabs[1].onApply(joinRows[0]);
  await flush();
  assert.deepStrictEqual(jsonable(page.groupCalls[2]), ['add', { id: 'b', machine: '' }, 'g1']);

  // A recent row that lives on another machine names it in the member ref the picker sends.
  const elsewhere = itemsOf(menu.recentItemsHtml('b', { starred: false, machine: 'box-2', group: null }));
  assert.strictEqual(elsewhere[1].machine, 'box-2', 'the item carries the row`s machine');
  clickOpener(page, elsewhere[1]);
  const remoteRows = (await picker.opts.tabs[0].loadRows()).groups[0].rows;
  await picker.opts.tabs[0].onApply(remoteRows[0]);
  await flush();
  assert.deepStrictEqual(jsonable(page.groupCalls[3]), ['create', { id: 'b', machine: 'box-2' }, { id: 'c', machine: '' }]);
});

test('the picker walks the page`s own candidates, uncapped (never a second candidate rule)', async () => {
  const page = loadPage();
  const menu = loadMenu(page);
  const picker = capturePicker(page);
  assert.ok(menu.openGroupPicker({ kind: 'group', src: 'b' }), 'the picker opened');
  const rows = (await picker.opts.tabs[0].loadRows()).groups[0].rows;
  assert.deepStrictEqual(jsonable(rows.map((r) => [r.data.id, r.label])), [['c', 'Chores']], 'the row`s own candidates, minus itself');
  assert.strictEqual(picker.walks.length, 1, 'one walk');
  assert.strictEqual(picker.walks[0][0], 'b');
  assert.strictEqual(picker.walks[0][1], Infinity, 'asked for without the old 12 cap');
});

test('with no opts the row`s own facts are read off the RENDERED row (group stamp, machine chip, pin class)', () => {
  const page = loadPage();
  const menu = loadMenu(page);
  mountRecentRow(page, { sessionId: 'b', groupId: 'g1', machine: 'box-2', pinned: true });

  const ctx = menu.recentRowContext('b');
  assert.strictEqual(ctx.starred, true, 'the .pinned class is the row`s star');
  assert.strictEqual(ctx.machine, 'box-2');
  assert.deepStrictEqual(jsonable(ctx.group), { id: 'g1', name: 'g1', pinned: false });

  const items = itemsOf(menu.recentItemsHtml('b'));
  assert.strictEqual(items[0].label, 'Unstar', 'the row itself said it is starred');
  assert.match(items.find((i) => i.onclick.indexOf('leaveGroupRow(') >= 0).onclick, /'b','box-2'/,
    'and the member ref carries the row`s machine');
  assert.strictEqual(menu.recentRowContext('nope'), null, 'a row that is not in the list reads as nothing');
});

test('openRecentRowMenu mounts ONE menu at the pointer, and nothing at all for an unknown row', () => {
  const page = loadPage();
  const menu = loadMenu(page);
  mountRecentRow(page, { sessionId: 'b', groupId: '', machine: '', pinned: false });

  const opened = menu.openRecentRowMenu({ clientX: 10, clientY: 12, preventDefault() {}, stopPropagation() {} }, 'b');
  assert.ok(opened, 'the menu opened');
  assert.strictEqual(opened.className, 'tab-context-menu');
  assert.strictEqual(opened.id, 'session-group-context-menu', 'ONE menu id, shared with the Active menu');
  assert.match(String(opened.innerHTML), /CTMSessionGroupMenu\.toggleStar\('b'\)/);
  assert.strictEqual(opened.style.position, 'fixed');
  assert.strictEqual(opened.style.left, '10px');
  assert.strictEqual(menu.openRecentRowMenu({ clientX: 0, clientY: 0 }, ''), null, 'an empty id opens nothing');
});

// ==================================================================================================
// The server search results group identically
// ==================================================================================================

test('renderServerSearchResults runs the SAME renderer the sidebar recent list runs', () => {
  const start = INDEX_SOURCE.indexOf('function renderServerSearchResults(');
  assert.ok(start > 0, 'the server search renderer is still in the page');
  const body = INDEX_SOURCE.slice(start, INDEX_SOURCE.indexOf('\nfunction ', start + 1));
  assert.match(body, /const searchRowHtml = \(s\) => \{/, 'the row is a named renderer, so it can be re-used');
  assert.match(body,
    /const html = \(typeof recentProgramRowsHtml === 'function'\) \? recentProgramRowsHtml\(results, \{ itemHtml: searchRowHtml, groupExpandedMap: state\.groupExpanded, escHtml: escHtml \}\) : results\.map\(searchRowHtml\)\.join\(''\);/,
    'ONE call into the same module, with the same pref map');
  assert.match(body, /data-group-id="/, 'and the search row carries the group stamp too');

  // Behaviour: the same payload through the same renderer produces the same group, whatever the row
  // renderer is -- which is what "group identically" means for a list the sidebar does not own.
  const rows = [grouped('b', 1, { group: { name: 'Search train' } }), grouped('a', 0, { group: { name: 'Search train' } })];
  const searchHtml = render.recentProgramRowsHtml(rows, opts({ itemHtml: (row) => '<div class="recent-item">' + row.id + '</div>' }));
  assert.strictEqual(searchHtml.split('<details class="recent-group"').length - 1, 1);
  assert.match(searchHtml, /data-group-id="g1"/);
  assert.ok(searchHtml.indexOf('>a<') < searchHtml.indexOf('>b<'), 'position order, as in the Recent list');
});

// ==================================================================================================
// Resuming a closed member puts the group back in Active
// ==================================================================================================

test('resuming a closed member re-derives the group in Active -- the stamp is the only input', () => {
  // The derivation, over the one stamp: a row that is live lands in the Active payload, a row that is
  // not lands in `/api/recent-sessions`. Nothing in either list stores "which list I am in".
  const closed = [recentRow('b', { group: GROUP({ name: 'Release train', pinned: true }) })];
  const liveEntries = [];

  const activeHeads = (entries) => tree.flattenActiveSessionTree(
    tree.buildActiveSessionTree(entries, { bucketOf: (id, s) => s.meta.bucket, compareRows: () => 0 }),
    { rowHtml: (id) => '<r id="' + id + '">', escHtml: String, groupExpandedMap: {} },
  ).filter((unit) => unit.key === groups.GROUP_HEAD_PREFIX + 'g1');

  assert.deepStrictEqual(activeHeads(liveEntries), [], 'no live member -> no Active head');
  assert.deepStrictEqual(render.recentGroupModel(closed).groups.map((g) => [g.id, g.name, g.pinned]),
    [['g1', 'Release train', true]], 'the closed member is what puts the group in Recent');

  // The member resumes: the same row, now live (its stamp is untouched -- the write stamped it, the resume
  // only changes which payload lists it).
  const resumedEntry = ['b', { meta: { group: closed[0].group, bucket: 'running', order: 0 } }];
  const heads = activeHeads([resumedEntry]);
  assert.strictEqual(heads.length, 1, 'the group is in Active again');
  assert.match(heads[0].html, /data-group-id="g1"/);
  assert.match(heads[0].html, /Release train/);
  assert.match(heads[0].html, /data-group-pin="g1" aria-pressed="true"/, 'with the same pin the group had');
  assert.deepStrictEqual(render.recentGroupModel([]).groups, [],
    'and the Recent list no longer draws it, because the row it grouped is gone');
});

// ==================================================================================================
// the wiring (public/index.html) -- it may not grow
// ==================================================================================================

test('wiring: the page keeps the modules, the pref map and its frozen line ceiling', () => {
  assert.match(INDEX_SOURCE, /<script src="js\/core\/user-groups\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/, 'the group rule is loaded');
  assert.match(INDEX_SOURCE, /<script src="js\/core\/session-group-menu\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/, 'so is the menu');
  assert.match(INDEX_SOURCE, /<script src="js\/core\/program-group-render\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/, 'and the Recent renderer');
  const start = INDEX_SOURCE.indexOf('function renderRecentSessions(');
  assert.match(INDEX_SOURCE.slice(start, INDEX_SOURCE.indexOf('\nfunction ', start + 1)),
    /recentProgramRowsHtml\(sessions, \{ itemHtml: \(row\) => sessionItemHtml\(row, \{ activeIndex: _activeIndex \}\), groupExpandedMap: state\.groupExpanded, escHtml: escHtml \}\)/,
    'the Recent list hands the renderer the SAME pref map the Active list uses');

  // The ceiling is indexHtmlCeiling(): the freeze ledger plus headroom, one declaration, the ONE ratchet for
  // this page (tests/helpers/file-size-ceiling.js). The exact-equality pin that used to live here (=== 40166)
  // was the trap -- it froze this page's own measured count, so any later landing that touched the page failed a
  // test it did not cause.
  const lines = lineCount(INDEX_SOURCE);
  assert.ok(lines <= indexHtmlCeiling(), 'index.html is ' + lines + ' lines, ceiling ' + indexHtmlCeiling());
});

// ==================================================================================================
// harness: a DOM stub + the page slices (public/index.html) in one vm sandbox
// ==================================================================================================

function matches(node, selector) {
  const compound = String(selector).trim();
  if (compound === '*') return true;
  const attr = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(compound);
  if (attr) {
    const value = node.getAttribute(attr[1]);
    if (attr[2] === undefined) { if (value === null) return false; }
    else if (value !== attr[2]) return false;
  }
  const rest = compound.replace(/\[[^\]]*\]/g, '').replace(/:[a-z-]+(\([^)]*\))?/g, '');
  const cls = /\.([\w-]+)/.exec(rest);
  if (cls && !String(node.className).split(/\s+/).includes(cls[1])) return false;
  const id = /#([\w-]+)/.exec(rest);
  if (id && node.getAttribute('id') !== id[1]) return false;
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest);
  if (tag && node.tagName !== tag[1].toUpperCase()) return false;
  return true;
}

function makeDom() {
  const docListeners = {};

  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '', style: {}, innerHTML: '', open: false,
      childNodes: [], parentNode: null, attrs: {}, offsetWidth: 0, offsetHeight: 0,
      get classList() {
        return {
          contains: (name) => String(el.className).split(/\s+/).includes(name),
          add: (name) => { if (!String(el.className).split(/\s+/).includes(name)) el.className = (el.className + ' ' + name).trim(); },
          remove: (name) => { el.className = String(el.className).split(/\s+/).filter((c) => c && c !== name).join(' '); },
        };
      },
      appendChild(child) { el.childNodes.push(child); child.parentNode = el; return child; },
      removeChild(child) {
        const at = el.childNodes.indexOf(child);
        if (at >= 0) el.childNodes.splice(at, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(name, value) { el.attrs[String(name)] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)) ? el.attrs[String(name)] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)); },
      addEventListener(type, fn) { (el.listeners = el.listeners || {})[type] = (el.listeners[type] || []).concat(fn); },
      removeEventListener(type, fn) {
        const list = (el.listeners || {})[type] || [];
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = (n) => {
          for (const child of n.childNodes) {
            if (child.tagName && matches(child, selector)) out.push(child);
            if (child.childNodes) walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      closest(selector) {
        let cursor = el;
        while (cursor) { if (cursor.tagName && matches(cursor, selector)) return cursor; cursor = cursor.parentNode; }
        return null;
      },
    };
    return el;
  }

  const body = node('body');
  const recentList = node('div');
  recentList.className = 'recent-list';
  recentList.setAttribute('id', 'recent-session-list');
  body.appendChild(recentList);

  const document = {
    body: body,
    defaultView: null,
    createElement: (tag) => node(tag),
    getElementById: (id) => body.querySelectorAll('[id="' + id + '"]')[0] || null,
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
  };

  return { document: document, body: body, recentList: recentList, node: node, docListeners: docListeners };
}

/** The page's own Recent row, mounted as the page builds it (a `.recent-item[data-session-id]`). */
function mountRecentRow(page, spec) {
  const row = page.dom.node('div');
  row.className = 'recent-item' + (spec.pinned ? ' pinned' : '');
  row.setAttribute('data-session-id', spec.sessionId);
  if (spec.groupId) row.setAttribute('data-group-id', spec.groupId);
  if (spec.machine) {
    const chip = page.dom.node('span');
    chip.className = 'machine-chip';
    chip.setAttribute('data-machine-id', spec.machine);
    row.appendChild(chip);
  }
  page.dom.recentList.appendChild(row);
  return row;
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status: status, json: () => Promise.resolve(body) };
}

const jsonable = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

// `togglePinSession` (public/index.html:31910) sliced, not copied: the menu's star item must reach the
// page's ONE star writer, endpoint and optimistic update included.
const PIN_SESSION_SOURCE = (() => {
  const start = INDEX_SOURCE.indexOf('function togglePinSession(');
  assert.ok(start > 0, 'togglePinSession is in public/index.html');
  const end = INDEX_SOURCE.indexOf('\nfunction ', start + 1);
  const source = INDEX_SOURCE.slice(start, end === -1 ? undefined : end);
  assert.ok(source.includes('/api/session/star'), 'the slice is the whole function');
  return source;
})();

// `sessionItemHtml` (public/index.html:32684) sliced: the Recent row TEMPLATE as shipped.
const SESSION_ITEM_SOURCE = (() => {
  const start = INDEX_SOURCE.indexOf('function sessionItemHtml(');
  assert.ok(start > 0, 'sessionItemHtml is in public/index.html');
  const end = INDEX_SOURCE.indexOf('\nfunction ', start + 1);
  const source = INDEX_SOURCE.slice(start, end === -1 ? undefined : end);
  assert.ok(source.includes('oncontextmenu'), 'the slice is the whole function');
  return source;
})();

// The Recent row's tooltip / aria label is TITLE_SOURCE_LABEL[source] read through
// the ONE desktop title module, so the sandbox carries the real public/js/core/session-selectors.js
// (a classic script with no exports) plus the page helper sliced from index.html.
const SESSION_SELECTORS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
const TITLE_SOURCE_ATTR_SOURCE = (() => {
  const start = INDEX_SOURCE.indexOf('function recentTitleSourceAttr(');
  assert.ok(start > 0, 'recentTitleSourceAttr is in public/index.html');
  const end = INDEX_SOURCE.indexOf('\nfunction ', start + 1);
  return INDEX_SOURCE.slice(start, end === -1 ? undefined : end);
})();

// `onDataChanged` (public/index.html:35482) sliced: with the `session-groups` resource only the
// branch runs, so the sandbox needs no other global.
const ON_DATA_CHANGED_SOURCE = (() => {
  const start = INDEX_SOURCE.indexOf('function onDataChanged(');
  assert.ok(start > 0, 'onDataChanged is in public/index.html');
  const end = INDEX_SOURCE.indexOf('\nfunction ', start + 1);
  return INDEX_SOURCE.slice(start, end === -1 ? undefined : end);
})();

/**
 * One vm sandbox with the DOM stub, the two sliced page functions, the real
 * public/js/core/session-group-menu.js, and the page globals the menu reads lazily
 * (`CTMSessionGroupActions`, `togglePinSession`, `_ctmState`, `savePref`).
 */
function loadPage() {
  const dom = makeDom();
  const requests = [];
  const prefs = [];
  const groupCalls = [];

  const actions = {
    groupOfId: () => null,
    groupCandidates: (id) => [{ id: 'b', label: 'Deploy pipeline' }, { id: 'c', label: 'Chores' }]
      .filter((row) => row.id !== id),
    groupList: () => [{ id: 'g1', name: 'Release train' }],
    groupModel: () => null,
    createGroupFrom: (src, dst) => { groupCalls.push(['create', src, dst]); return Promise.resolve('g9'); },
    addToGroup: (src, id) => { groupCalls.push(['add', src, id]); return Promise.resolve(true); },
    removeFromGroup: (src) => { groupCalls.push(['remove', src]); return Promise.resolve(true); },
    startGroupNameEdit: () => null,
    toggleGroupPin: () => null,
    closeGroup: () => null,
    ungroup: (id) => { groupCalls.push(['ungroup', id]); return Promise.resolve(true); },
  };

  const sandbox = {
    document: dom.document,
    window: null,
    console: console,
    state: { token: 'tok', reviewingSessionId: null },
    _ctmState: { groupExpanded: {} },
    CTMSessionGroupActions: actions,
    pinnedSessionIds: [],
    allRecentSessions: [],
    savePref: (key, value) => { prefs.push([key, value]); return Promise.resolve({ ok: true }); },
    fetch: (url, init) => {
      requests.push({ url: url, method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : null });
      return Promise.resolve(response(200, { ok: true }));
    },
    renderFilteredSessions: () => { sandbox.calls.filtered += 1; },
    scheduleStandupRefresh: () => {},
    refreshQpPromptsIfLoaded: () => {},
    getQpSessionId: () => null,
    // --- the sliced page function's own deps (public/index.html#sessionItemHtml) ---
    _siShowTitles: true,
    _siThisDevice: true,
    escHtml: escAll,
    timeAgo: () => 'just now',
    SessionActivityUtils: { recentSessionUpdatedValue: (s) => s.updatedAt || 0 },
    sessionDisplayText: (s, fallback) => String((s && (s.title || s.firstMessage)) || fallback),
    branchMetaHtml: (branch) => '<span class="branch">' + branch + '</span>',
    recentSessionAgentBadgeHtml: () => '',
    machineChipHtml: () => '',
    recentSessionActiveInfo: () => null,
    recentSessionActiveBadgeHtml: () => '',
    calls: { filtered: 0, recent: 0 },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  dom.document.defaultView = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SESSION_SELECTORS_SRC, sandbox, { filename: 'session-selectors.js' });
  vm.runInContext(TITLE_SOURCE_ATTR_SOURCE, sandbox, { filename: 'index.html#recentTitleSourceAttr' });
  vm.runInContext(PIN_SESSION_SOURCE, sandbox, { filename: 'index.html#togglePinSession' });
  vm.runInContext(SESSION_ITEM_SOURCE, sandbox, { filename: 'index.html#sessionItemHtml' });
  return { sandbox: sandbox, dom: dom, requests: requests, prefs: prefs, groupCalls: groupCalls };
}

/** The page's `onDataChanged` as shipped (its own slice), so the branch under test is the real one. */
function runOnDataChanged(page) {
  vm.runInContext(ON_DATA_CHANGED_SOURCE, page.sandbox, { filename: 'index.html#onDataChanged' });
  return page.sandbox;
}

function loadMenu(page) {
  vm.runInContext(MENU_SOURCE, page.sandbox, { filename: 'session-group-menu.js' });
  return page.sandbox.CTMSessionGroupMenu;
}

/**
 * The items of a builder's HTML: `{label, onclick, open, src, machine}` per `.ctx-item`, in document
 * order. "Group with…"/"Add to group…" are ONE enabled item each that OPENS the repo's own
 * `CtmModelPicker`, so they carry the `data-sg-open`/`data-sg-src`/`data-sg-machine` opener attributes and
 * NO inline handler -- the module's ONE delegated click listener reads them (see `clickOpener`).
 */
function itemsOf(html) {
  return String(html).split('<div class="ctx-item').slice(1).map((chunk) => {
    const tag = chunk.slice(0, chunk.indexOf('>'));
    const onclick = /onclick="([^"]*)"/.exec(chunk);
    const label = /^[^>]*>([^<]*)</.exec(chunk);
    const attr = (name) => {
      const found = new RegExp(name + '="([^"]*)"').exec(tag);
      return found ? found[1] : '';
    };
    return {
      onclick: onclick ? onclick[1] : '',
      label: label ? label[1].trim() : '',
      open: attr('data-sg-open'), src: attr('data-sg-src'), machine: attr('data-sg-machine'),
    };
  });
}

/**
 * The shared combobox, stubbed exactly as the menu module opens it: `globalThis.CtmModelPicker = { open(opts) }`.
 * `walks` records every `groupCandidates(id, limit)` the menu asks for, so "no cap" is assertable.
 */
function capturePicker(page) {
  const seen = [];
  const walks = [];
  const actions = page.sandbox.CTMSessionGroupActions;
  const inner = actions.groupCandidates;
  actions.groupCandidates = (id, limit) => { walks.push([id, limit]); return inner(id, limit); };
  page.sandbox.CtmModelPicker = { open(opts) { seen.push(opts); return { close() {} }; } };
  return { all: seen, walks: walks, get count() { return seen.length; }, get opts() { return seen[seen.length - 1] || null; } };
}

/** Click the item the way the browser does: the module's ONE delegated listener, with the item's own node. */
function clickOpener(page, item) {
  const node = page.dom.node('div');
  node.setAttribute('data-sg-open', item.open);
  node.setAttribute('data-sg-src', item.src);
  node.setAttribute('data-sg-machine', item.machine);
  const event = { type: 'click', target: node, preventDefault() {}, stopPropagation() {} };
  for (const fn of (page.dom.docListeners.click || []).slice()) fn(event);
  return event;
}

/** Run a menu item's onclick exactly as the browser would (the handler is a real global lookup). */
function runItem(page, handler) {
  return vm.runInContext(handler, page.sandbox, { filename: 'menu-item.js' });
}
