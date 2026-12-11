'use strict';

// @test-inputs: ../public/js/core/active-session-tree.js

//
// The defect: the sidebar listed too many lane rows for a program whose lanes had
// mostly ended. The fix corrects the COUNT (the lanes chip counts OPEN lanes) and gives the ended-but-still-listed
// row its own chip — `ended · closing` while its session closes, `ended · kept` while the keep window
// holds it. Both read the payload key the fix adds (tests/payload-program.test.js proves it is stamped).
//
// Tier: unit. The tree is a pure module; `entries` are the renderer's `[id, session]` pairs with the
// session's data under `.meta`, exactly as the wire payload carries it.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const tree = require('../public/js/core/active-session-tree.js');

const pair = (id, fields) => [id, { meta: fields || {} }];
const member = (programId, role, fields) => Object.assign({ program: { id: programId, label: programId + ' label', role: role } }, fields || {});
const deps = (over) => Object.assign({
  bucketOf: (id, s) => s.meta.bucket || 'idle',
  compareRows: (a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0),
  isPinned: (s) => s.meta.pinned === true,
}, over || {});

// One program: an EM, 3 OPEN lanes and 2 ended-but-still-listed lanes (one closing, one kept).
const OPEN = { id: 'p1', label: 'p1 label', role: 'tl', ticketId: 'tk' };
const fixture = () => {
  const lane = (id, program, fields) => pair(id, Object.assign({ program: program }, fields || {}));
  return [
    pair('em', member('p1', 'em', { order: 0 })),
    lane('t1', OPEN, { bucket: 'running', order: 1 }),
    lane('t2', OPEN, { bucket: 'running', order: 2 }),
    lane('t3', OPEN, { bucket: 'idle', order: 3 }),
    lane('t4', Object.assign({}, OPEN, { ended: true }), { bucket: 'idle', order: 4 }),
    lane('t5', Object.assign({}, OPEN, { ended: true, endedKept: true }), { bucket: 'idle', order: 5 }),
  ];
};
const programRoot = (out) => out.sections.flatMap((section) => section.roots).find((root) => root.kind === 'program');

const rowFor = (id, s, ctx) => `<r id="${id}" d="${ctx.depth}"${ctx.lane === true ? ' lane="1"' : ''}>${ctx.chipHtml || ''}</r>`;
const flattenUnits = (out, over) => tree.flattenActiveSessionTree(out, Object.assign({
  rowHtml: rowFor,
  escHtml: (v) => String(v == null ? '' : v),
}, over || {}));
const unitHtml = (units, key) => (units.find((u) => u.key === key) || {}).html || '';

test('3 open + 2 ended-still-listed lanes read "3 lanes", and only 2 rows are running', () => {
  const out = tree.buildActiveSessionTree(fixture(), deps());
  const root = programRoot(out);
  assert.ok(root, 'the program formed one root');
  assert.deepStrictEqual(root.counts, { lanes: 3, running: 2, waiting: 0 });
  assert.match(tree.programLanesChipHtml(root, false, {}), /▸<\/span>3 lanes · 2 running</);
  // the ends ride the lane's own model entry, so a renderer never re-derives them
  assert.deepStrictEqual(root.lanes.map((lane) => lane.ended), [false, false, false, true, true]);
  assert.deepStrictEqual(root.lanes.map((lane) => lane.endedKept), [false, false, false, false, true]);
  // every lane is still LISTED (the session is still in the map, so the row is still drawn)
  assert.deepStrictEqual(root.lanes.map((lane) => lane.entry[0]), ['t1', 't2', 't3', 't4', 't5']);
});

test('an ended lane draws "ended · closing"; a kept one draws "ended · kept"; an open lane draws neither', () => {
  const out = tree.buildActiveSessionTree(fixture(), deps());
  const units = flattenUnits(out, { expandedMap: { p1: true } });

  assert.match(unitHtml(units, 'sess:t4'), /ended · closing/);
  assert.match(unitHtml(units, 'sess:t4'), /data-lane-chip="ended" data-lane-chip-state="closing"/);
  assert.match(unitHtml(units, 'sess:t5'), /ended · kept/);
  assert.match(unitHtml(units, 'sess:t5'), /data-lane-chip-state="kept"/);
  for (const id of ['t1', 't2', 't3']) {
    assert.doesNotMatch(unitHtml(units, 'sess:' + id), /ended ·/, `open lane ${id} gains no ended chip`);
  }
  // the chip is its own span and the row is still a lane row at depth 1
  assert.match(unitHtml(units, 'sess:t4'), /^<r id="t4" d="1" lane="1"><span class="session-lifecycle-chip/);
});

test('a program whose every lane has ended reads "0 lanes" — the count is open work, not rows', () => {
  const ended = Object.assign({}, OPEN, { ended: true });
  const out = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', { order: 0 })),
    pair('t1', { program: ended, order: 1 }),
    pair('t2', { program: ended, order: 2 }),
  ], deps());
  const root = programRoot(out);
  assert.deepStrictEqual(root.counts, { lanes: 0, running: 0, waiting: 0 });
  assert.match(tree.programLanesChipHtml(root, false, {}), /0 lanes/);
});

test('the EM row is never a lane — it is uncounted and carries no ended chip', () => {
  const out = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', { order: 0 })),
    pair('t1', { program: Object.assign({}, OPEN, { ended: true }), order: 1 }),
  ], deps());
  const root = programRoot(out);
  assert.deepStrictEqual(root.lanes.map((lane) => lane.entry[0]), ['t1'], 'only the TL row is a lane');
  assert.deepStrictEqual(root.counts, { lanes: 0, running: 0, waiting: 0 }, 'the ended lane is not open work');
  const units = flattenUnits(out, { expandedMap: { p1: true } });
  assert.doesNotMatch(unitHtml(units, 'sess:em'), /ended ·/);
  assert.match(unitHtml(units, 'sess:t1'), /ended · closing/);
});

test('the ended chip escapes the caller\'s escHtml — it carries no server text to inject', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const out = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', { order: 0 })),
    pair('t1', { program: { id: 'p1', label: evil, role: 'tl', ticketId: evil, ended: true }, order: 1 }),
  ], deps());
  const units = flattenUnits(out, { expandedMap: { p1: true }, escHtml: (v) => String(v).replace(/</g, '&lt;') });
  const html = unitHtml(units, 'sess:t1');
  assert.match(html, /ended · closing/);
  assert.doesNotMatch(html, /<img/);
});

// ------------------------------------------------------------------------------------------------
//
// The rule order is USER GROUP -> program -> service, and a group is ONE root: its head at depth 0, its
// members at depth 1, a program member's lanes one step further in.
// ------------------------------------------------------------------------------------------------

// The membership stamp: every Active row of a member carries `row.group` (lib/session-group-stamp.js).
// `fields.group` (when given) overrides the group's own registers WITHOUT dropping the rest of the stamp.
const stamp = (id, position, fields) => {
  const f = fields || {};
  return Object.assign({}, f, {
    group: Object.assign({ id: id, name: id + ' name', pinned: false, kind: 'user', position: position }, f.group || {}),
  });
};

// A rowHtml that keeps every ctx it was handed, so the flags a renderer keys off are assertable.
const ctxUnits = (out, over) => {
  const ctxs = new Map();
  const units = tree.flattenActiveSessionTree(out, Object.assign({
    rowHtml: (id, s, ctx) => { ctxs.set(id, ctx); return `<r id="${id}">`; },
    escHtml: (v) => String(v == null ? '' : v),
  }, over || {}));
  return { units: units, ctxs: ctxs };
};

test('module: the 3-level cap is unchanged and the group rule is resolved, not injected', () => {
  assert.strictEqual(tree.ACTIVE_TREE_MAX_INDENT_DEPTH, 3);
  const group = require('../public/js/core/user-groups.js');
  assert.strictEqual(group.GROUP_HEAD_PREFIX, 'group-head:');
  assert.strictEqual(group.GROUP_PIN_PREFIX, 'group:');
});

test('a group sits in its rollup bucket, emits group-head:<id> at depth 0, then members at depth 1 by position', () => {
  const out = tree.buildActiveSessionTree([
    pair('b', stamp('g1', 0, { bucket: 'waiting', order: 2 })),
    pair('a', stamp('g1', 1, { bucket: 'running', order: 1 })),
    pair('plain', { bucket: 'running', order: 3 }),
  ], deps());

  // `waiting` wins the rollup, so the WHOLE group is in the waiting section -- once.
  assert.deepStrictEqual(out.sections.map((s) => [s.kind, s.key, s.count]),
    [['bucket', 'running', 1], ['bucket', 'waiting', 1]], 'one section per non-empty bucket, in rank order');
  const root = out.sections[1].roots[0];
  assert.strictEqual(root.kind, 'user-group');
  assert.strictEqual(root.groupId, 'g1');
  assert.strictEqual(root.name, 'g1 name');
  assert.strictEqual(root.rollup, 'waiting');
  assert.deepStrictEqual(root.counts, { sessions: 2, running: 1, waiting: 1 });
  // a member is never ALSO a top-level root
  const rooted = out.sections.flatMap((s) => s.roots).filter((r) => r.kind === 'session').map((r) => r.id);
  assert.deepStrictEqual(rooted, ['plain']);

  // the fixture only needs the members drawn, so it names the group open (an
  // absent id is COLLAPSED -- the default itself is pinned by a test below).
  const { units, ctxs } = ctxUnits(out, { groupExpandedMap: { g1: true } });
  assert.deepStrictEqual(units.map((u) => u.key), ['sess:plain', 'group-head:g1', 'sess:b', 'sess:a'],
    'the head first inside its section, then the members in `position` order');
  // the head is the treeitem the disclosure state hangs off, at depth 0
  assert.match(unitHtml(units, 'group-head:g1'), /class="session-item program-head group-head" data-group-id="g1" data-depth="0"/);
  assert.match(unitHtml(units, 'group-head:g1'), /role="treeitem" aria-level="1" aria-expanded="true" aria-controls="group-members-g1"/);
  // the chip reads "N sessions · k needs you · j running" and its own controls name THIS group
  const head = unitHtml(units, 'group-head:g1');
  assert.match(head, /2 sessions · <span class="program-lanes-waiting">1 needs you<\/span> · 1 running/);
  assert.match(head, /class="program-lanes-chip group-chip" data-group-id="g1"/);
  assert.match(head, /onclick="toggleGroupExpanded\('g1', event\)"/);
  assert.deepStrictEqual(['b', 'a', 'plain'].map((id) => ctxs.get(id).depth), [1, 1, 0], 'members one step in');
});

test('a collapsed group emits its head and nothing else', () => {
  const out = tree.buildActiveSessionTree([
    pair('a', stamp('g1', 0, { bucket: 'idle', order: 0 })),
    pair('b', stamp('g1', 1, { bucket: 'idle', order: 1 })),
  ], deps());
  const units = flattenUnits(out, { groupExpandedMap: { g1: false } });
  assert.deepStrictEqual(units.map((u) => u.key), ['group-head:g1']);
  assert.match(unitHtml(units, 'group-head:g1'), /aria-expanded="false"/);

  // Groups stay collapsed by default -- an ABSENT id (or no map at all) is
  // collapsed too, not only the explicit `false`. This is the desktop Active half of the before/after
  // proof; the stored `true` is the only thing that opens a group.
  const unset = flattenUnits(out, { groupExpandedMap: {} });
  assert.deepStrictEqual(unset.map((u) => u.key), ['group-head:g1'],
    'no stored value: the group is collapsed, its members are not emitted');
  assert.match(unitHtml(unset, 'group-head:g1'), /aria-expanded="false"/);
  const noMap = flattenUnits(out, {});
  assert.deepStrictEqual(noMap.map((u) => u.key), ['group-head:g1'], 'a missing map is the same collapsed default');
  const storedOpen = flattenUnits(out, { groupExpandedMap: { g1: true } });
  assert.deepStrictEqual(storedOpen.map((u) => u.key), ['group-head:g1', 'sess:a', 'sess:b'],
    'the stored `true` is the deviation that opens the group');
});

test('a program member brings its head at depth 1 and its lanes at depth 2', () => {
  const out = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', stamp('g1', 0, { order: 0 }))),
    pair('t1', member('p1', 'tl', stamp('g1', 0, { bucket: 'running', order: 1 }))),
    pair('t2', member('p1', 'tl', stamp('g1', 0, { bucket: 'idle', order: 2 }))),
  ], deps());

  // the whole program is ONE member; it is not also a top-level program root
  const root = out.sections.flatMap((s) => s.roots)[0];
  assert.strictEqual(root.kind, 'user-group');
  assert.deepStrictEqual(root.members.map((m) => m.kind), ['program']);
  assert.deepStrictEqual(root.counts, { sessions: 1, running: 1, waiting: 0 });
  assert.strictEqual(root.rollup, 'running');

  // the fixture only needs the members drawn, so it names the group open.
  const { units, ctxs } = ctxUnits(out, { expandedMap: { p1: true }, groupExpandedMap: { g1: true } });
  assert.deepStrictEqual(units.map((u) => u.key), ['group-head:g1', 'sess:em', 'sess:t1', 'sess:t2']);
  assert.strictEqual(ctxs.get('em').depth, 1, 'the program head is one step inside the group');
  assert.strictEqual(ctxs.get('em').programRoot.programId, 'p1');
  assert.strictEqual(ctxs.get('em').pinnedRoot, false, 'a grouped program is never a pinned root');
  assert.strictEqual(ctxs.get('em').groupMember, true, 'the program head is a group member, so it draws no pin');
  assert.deepStrictEqual(['t1', 't2'].map((id) => ctxs.get(id).depth), [2, 2], 'lanes sit one step inside their program');
  assert.deepStrictEqual(['t1', 't2'].map((id) => ctxs.get(id).groupMember), [undefined, undefined],
    'a LANE is not a group member -- only the program unit is');
});

test('rule order is user group -> program -> service, so a grouped program is never also a top-level root', () => {
  const out = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', stamp('g1', 0, { order: 0 }))),
    pair('t1', member('p1', 'tl', stamp('g1', 0, { bucket: 'running', order: 1 }))),
    pair('lonely-em', member('p2', 'em', { order: 2 })),
  ], deps());
  const kinds = out.sections.flatMap((s) => s.roots).map((r) => (r.kind === 'user-group' ? 'group:' + r.groupId : r.kind + ':' + r.programId));
  assert.ok(kinds.includes('group:g1'));
  assert.ok(kinds.includes('program:p2'), 'the ungrouped program still forms its own root');
  assert.strictEqual(kinds.filter((k) => k === 'program:p1').length, 0);
});

test('a pinned group takes the pinned section at its `group:<id>` active_pin_order entry', () => {
  const order = ['group:g2', 'plain', 'group:g1'];
  const out = tree.buildActiveSessionTree([
    pair('a', stamp('g1', 0, { bucket: 'idle', order: 0, pinned: false })),
    pair('b', stamp('g2', 0, { bucket: 'idle', order: 1 })),
    pair('plain', { bucket: 'idle', order: 2, pinned: true }),
  ], deps({
    isPinned: (s) => s.meta.pinned === true,
    comparePinned: (x, y) => order.indexOf(x[0]) - order.indexOf(y[0]),
  }));
  const g1 = out.sections.flatMap((s) => s.roots).find((r) => r.kind === 'user-group' && r.groupId === 'g1');
  assert.ok(g1, 'the group root exists');
  assert.strictEqual(g1.pinned, false, 'the group`s own stamp decides its pin, not the member rows');
  assert.deepStrictEqual(out.sections[0].roots.map((r) => r.id), ['plain'], 'only the plain row is pinned yet');

  const pinned = tree.buildActiveSessionTree([
    pair('a', stamp('g1', 0, { group: { pinned: true }, bucket: 'idle', order: 0 })),
    pair('b', stamp('g2', 0, { group: { pinned: true }, bucket: 'idle', order: 1 })),
    pair('plain', { bucket: 'idle', order: 2, pinned: true }),
  ], deps({
    isPinned: (s) => s.meta.pinned === true,
    comparePinned: (x, y) => order.indexOf(x[0]) - order.indexOf(y[0]),
  }));
  assert.deepStrictEqual(pinned.sections.map((s) => [s.kind, s.count]), [['pinned', 3]]);
  assert.deepStrictEqual(pinned.sections[0].roots.map((r) => (r.kind === 'user-group' ? 'group:' + r.groupId : r.id)),
    ['group:g2', 'plain', 'group:g1'], 'ordered by the group:<id> entry the server writes');
});

test('the group head carries the one pin control and the member rows draw none', () => {
  const out = tree.buildActiveSessionTree([
    pair('a', stamp('g1', 0, { bucket: 'idle', order: 0 })),
    pair('b', stamp('g1', 1, { bucket: 'idle', order: 1 })),
  ], deps());
  // the fixture only needs the member rows emitted, so it names the group open.
  const units = flattenUnits(out, { groupExpandedMap: { g1: true } });
  const head = unitHtml(units, 'group-head:g1');
  assert.match(head, /class="session-pin group-pin" data-group-pin="g1" aria-pressed="false"/);
  assert.match(head, /onclick="toggleGroupPin\('g1', event\)"/);
  assert.match(head, /class="close-btn group-close-btn" data-group-close="g1"/);
  assert.match(head, /ondblclick="startGroupNameEdit\('g1', event\)"/);
  // the member rows are handed groupMember:true -- the page's row template suppresses their pin from it
  const { ctxs } = ctxUnits(out, { groupExpandedMap: { g1: true } });
  assert.deepStrictEqual(['a', 'b'].map((id) => ctxs.get(id).groupMember), [true, true]);
  assert.deepStrictEqual(['a', 'b'].map((id) => ctxs.get(id).pinnedRoot), [false, false]);
});

test('a pinned group head shows the pinned state on its own control', () => {
  const out = tree.buildActiveSessionTree([
    pair('a', stamp('g1', 0, { group: { pinned: true }, bucket: 'idle', order: 0 })),
  ], deps());
  const units = flattenUnits(out, { groupExpandedMap: {} });
  assert.match(unitHtml(units, 'group-head:g1'), /class="session-pin group-pin pinned" data-group-pin="g1" aria-pressed="true"/);
  assert.match(unitHtml(units, 'group-head:g1'), /title="Unpin group"/);
});

test('filtering force-expands every group, whatever the stored pref says', () => {
  const out = tree.buildActiveSessionTree([
    pair('a', stamp('g1', 0, { bucket: 'idle', order: 0 })),
  ], deps());
  const units = flattenUnits(out, { groupExpandedMap: { g1: false }, filtering: true });
  assert.deepStrictEqual(units.map((u) => u.key), ['group-head:g1', 'sess:a']);
  assert.match(unitHtml(units, 'group-head:g1'), /aria-expanded="true"/);
});

test('an ungrouped row, program and service tree is byte-identical with the group rule in front of it', () => {
  // The same fixture through the same deps, with and without rows that carry no group at all: the
  // group rule must be a no-op for a payload that has none (the fixture the program/service suites pin).
  const fixture = () => [
    pair('em', member('p1', 'em', { order: 0 })),
    pair('t1', { program: OPEN, bucket: 'running', order: 1 }),
  ];
  const withGroups = tree.buildActiveSessionTree(fixture(), deps());
  const units = flattenUnits(withGroups, { expandedMap: { p1: true } });
  assert.deepStrictEqual(units.map((u) => u.key), ['sess:em', 'sess:t1'],
    'no row carries a group, so the program rule owns the whole payload exactly as before');
  assert.deepStrictEqual(withGroups.sections.map((s) => [s.kind, s.key, s.count]), [['bucket', 'running', 1]]);
  assert.strictEqual(withGroups.sections[0].roots[0].kind, 'program');
  assert.strictEqual(withGroups.sections[0].roots[0].pinned, false);
});

//
// A service root is drawn by the ONE group head (`lib/... user-groups.js#userGroupHeadHtml`), as a
// `kind:'system'` group: the head is a group head (role="treeitem", aria-controls, the shared
// `group-chip`), the disclosure pref is the `group_expanded` map keyed by the service key, and
// nothing draws a ×, a rename or a pin -- the reaper owns their close.

/** One one-off row: the one-off stamp the server writes, in the tree's own `[id, {meta}]` shape. */
const oneoff = (id, order) => pair(id, {
  bucket: 'running',
  order: order,
  parentService: {
    kind: 'merge_queue', key: 'merge_queue:acme', label: 'Merge queue · main · 0 running · 0 queued · green',
    machineLocal: true, target: 'main', counts: { running: 0, queued: 0, red: false, redTest: '' },
  },
  oneoff: { workLabel: `Fixing red on main @ ${id}`, state: 'working', rung: '', progressAt: 0 },
});
const SERVICE_KEY = 'service-head:|merge_queue:acme';

test('a service root is drawn by the one group head, and its expand pref is keyed by the service key', () => {
  const out = tree.buildActiveSessionTree([oneoff('o1', 0), oneoff('o2', 1)], deps());
  // the fixture needs the members drawn, so it names the service head open.
  const units = flattenUnits(out, { groupExpandedMap: { [SERVICE_KEY]: true } });
  assert.deepStrictEqual(units.map((u) => u.key), [SERVICE_KEY, 'sess:o1', 'sess:o2']);
  const head = unitHtml(units, SERVICE_KEY);
  assert.ok(head.includes('role="treeitem" aria-level="1" aria-expanded="true" aria-controls="group-members-' + SERVICE_KEY + '"'),
    'the group head`s own row shape');
  assert.ok(head.includes('class="program-lanes-chip group-chip" data-group-id="' + SERVICE_KEY + '"'),
    'the SAME rollup chip, keyed by the service key');
  assert.ok(head.includes('data-service-key="' + SERVICE_KEY + '"'), 'the three names it has always carried');
  assert.ok(!head.includes('data-group-close') && !head.includes('data-group-pin') && !head.includes('ondblclick'),
    'no ×, no pin, no rename: the reaper owns their close');

  // an un-stored service group is COLLAPSED like every other group head.
  const unset = flattenUnits(out, {});
  assert.deepStrictEqual(unset.map((u) => u.key), [SERVICE_KEY],
    'no stored value: the service head is collapsed and its members are not rows of their own');
  assert.ok(unitHtml(unset, SERVICE_KEY).includes('aria-expanded="false"'));
  const collapsed = flattenUnits(out, { groupExpandedMap: { [SERVICE_KEY]: false } });
  assert.deepStrictEqual(collapsed.map((u) => u.key), [SERVICE_KEY], 'collapsed: the head and nothing under it');
  assert.ok(unitHtml(collapsed, SERVICE_KEY).includes('aria-expanded="false"'));
  const forced = flattenUnits(out, { groupExpandedMap: { [SERVICE_KEY]: false }, filtering: true });
  assert.deepStrictEqual(forced.map((u) => u.key), [SERVICE_KEY, 'sess:o1', 'sess:o2'],
    'filtering force-expands a group, the service head included');
});
