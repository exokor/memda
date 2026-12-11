'use strict';

// @test-inputs: ../public/js/active-session-search-fields.js ../public/js/core/active-session-tree.js

// The Active Sessions text filter kept a matched row's program EM
// and its parent lead. Filtering ran BEFORE the tree was built, so a lane whose text matched survived
// while its program's EM (title "example-program", no "work" in it) did not -- the tree then drew the
// grey, unselectable `program-head:<id>` synthetic head instead of the EM row. The standard tree-filter
// rule is: a match keeps its ancestors visible. `CTMActiveSessionSearch.withAncestors` applies exactly
// the worker->lead key (`meta.parentAgentSessionId`) `active-session-tree.js` attaches a worker with.
//
// Tier: unit. Both modules are pure and dual-runtime (browser globals, module.exports for tests).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const sf = require('../public/js/active-session-search-fields.js');
const tree = require('../public/js/core/active-session-tree.js');

const e = (id, meta) => [id, { meta: meta || {} }];
const em = (programId, label) => e('em:' + programId, { program: { id: programId, label: label || programId, role: 'em' } });
const lane = (programId, id) => e(id, { program: { id: programId, label: programId, role: 'tl' } });
const worker = (id, parentId) => e(id, { agentRole: 'worker', parentAgentSessionId: parentId });
const ids = (entries) => entries.map((entry) => entry[0]);

// --- withAncestors unit rules ---------------------------------------------------------

test('a matched lane brings back its EM', () => {
  const all = [em('p1', 'example-program'), lane('p1', 't1'), e('x1')];
  const out = sf.withAncestors(all, [all[1]]);
  assert.deepStrictEqual(ids(out), ['em:p1', 't1']);
});

test('a matched lane worker brings back the lane and the EM', () => {
  const all = [em('p1', 'example-program'), lane('p1', 't1'), worker('w1', 't1'), e('x1')];
  const out = sf.withAncestors(all, [all[2]]);
  assert.deepStrictEqual(ids(out), ['em:p1', 't1', 'w1']);
});

test('a matched worker of a plain lead brings back the lead', () => {
  const all = [e('lead1'), worker('w2', 'lead1'), e('x1')];
  const out = sf.withAncestors(all, [all[1]]);
  assert.deepStrictEqual(ids(out), ['lead1', 'w2']);
});

test('an EM that itself matches is not duplicated', () => {
  const all = [em('p1', 'example-program'), lane('p1', 't1')];
  const out = sf.withAncestors(all, [all[0]]);
  assert.deepStrictEqual(ids(out), ['em:p1']);
});

test('order equals all order, with no duplicates and unrelated rows left out', () => {
  const all = [e('x1'), em('p1'), e('x2'), lane('p1', 't1'), worker('w1', 't1'), e('x3')];
  const out = sf.withAncestors(all, [all[4], all[3]]);
  assert.deepStrictEqual(ids(out), ['em:p1', 't1', 'w1']);
});

test('malformed input returns kept unchanged and never throws', () => {
  const kept = [e('t1', { program: { id: 'p1', role: 'tl' } })];
  assert.strictEqual(sf.withAncestors(undefined, kept), kept);
  assert.strictEqual(sf.withAncestors(null, kept), kept);
  // rows with no meta, a null session, and a kept id absent from `all` must not throw
  assert.doesNotThrow(() => sf.withAncestors([['a'], ['b'], [null, null]], [['b'], ['ghost']]));
});

// --- The tree draws the EM row, not the synthetic head, after withAncestors -----------

// The query under test: a lane's text contains it, the EM's ("example-program") does not.
const QUERY = 'work';
const searchable = (entry) => {
  const meta = (entry[1] && entry[1].meta) || {};
  return String((meta.program && meta.program.label) || '') + ' ' + String(meta.subtitle || '');
};
// The bug's filter, verbatim: only the row whose own text matches survives.
const matchingRows = (all) => all.filter((entry) => searchable(entry).includes(QUERY));

const treeDeps = () => ({
  bucketOf: (id, s) => s.meta.bucket || 'idle',
  compareRows: (a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0),
});
const rowFor = (id, s, ctx) => `<r id="${String(id)}" d="${String(ctx.depth)}"></r>`;
// `syntheticHeadHtml` is required for the bug case: the tree only emits the `program-head:<id>` unit
// when the page supplies this builder (public/index.html:27179 does).
const syntheticHeadHtml = (root) => `<head id="${String(root.programId)}"></head>`;
const flatKeys = (entries) => tree.flattenActiveSessionTree(tree.buildActiveSessionTree(entries, treeDeps()), {
  rowHtml: rowFor,
  syntheticHeadHtml: syntheticHeadHtml,
  escHtml: (v) => String(v == null ? '' : v),
}).map((u) => u.key);

// One program: EM titled "example-program", one lane whose subtitle carries the query.
const bugFixture = () => [
  em('p1', 'example-program'),
  e('t1', { program: { id: 'p1', label: 'p1', role: 'tl' }, subtitle: 'worktree cleanup' }),
];

test('after withAncestors the tree holds sess:<emId> and no program-head:<programId>', () => {
  const all = bugFixture();
  const kept = matchingRows(all);
  assert.deepStrictEqual(ids(kept), ['t1'], 'only the lane matches the query');

  const keys = flatKeys(sf.withAncestors(all, kept));
  assert.ok(keys.includes('sess:em:p1'), 'the EM row is drawn');
  assert.ok(!keys.some((k) => k.startsWith('program-head:')), 'no synthetic program head');
});

test('WITHOUT withAncestors the same filter shows the program-head: key (reaches the bug)', () => {
  const all = bugFixture();
  const kept = matchingRows(all);

  const keys = flatKeys(kept);
  assert.ok(keys.includes('program-head:p1'), 'the bug: the EM is dropped, the synthetic head is drawn');
  assert.ok(!keys.includes('sess:em:p1'));
});

// --- The project/agent sidebar filter keeps the program EM ---------------------
// All rows are SYNTHETIC (made-up ids, paths and agent names only). `filterWithAncestors` is the pure
// half of public/index.html's `activeFilterProject || activeFilterAgent` step; the predicate below is
// the test's stand-in for `activeSessionPassesSidebarFilters` (it reads the row's own project/agent).

const sidebarRow = (id, fields) => [id, { meta: fields || {} }];
const programEm = (programId, fields) => sidebarRow('em:' + programId, Object.assign({ program: { id: programId, label: programId, role: 'em' } }, fields || {}));
const programLane = (programId, id, fields) => sidebarRow(id, Object.assign({ program: { id: programId, label: programId, role: 'tl' } }, fields || {}));

test('an agent filter keeps a program whose EM is another agent but whose lane matches', () => {
  const all = [
    programEm('p1', { agentType: 'claude' }),
    programLane('p1', 't1', { agentType: 'codex' }),
    sidebarRow('x1', { agentType: 'claude' }),
  ];
  const out = sf.filterWithAncestors(all, (s) => s.meta.agentType === 'codex');
  assert.deepStrictEqual(ids(out), ['em:p1', 't1'], 'the codex lane brings its claude EM');
});

test('a project filter matching only a lane\'s project keeps the EM too', () => {
  const all = [
    programEm('p1', { project: '/repo/em-wt' }),
    programLane('p1', 't1', { project: '/repo/lane-wt' }),
    sidebarRow('x1', { project: '/repo/other' }),
  ];
  const out = sf.filterWithAncestors(all, (s) => s.meta.project === '/repo/lane-wt');
  assert.deepStrictEqual(ids(out), ['em:p1', 't1'], 'the matching lane brings its EM');
});

test('a non-program row is filtered exactly as before (no ancestor is invented)', () => {
  const all = [sidebarRow('a', { agentType: 'claude' }), sidebarRow('b', { agentType: 'codex' })];
  const out = sf.filterWithAncestors(all, (s) => s.meta.agentType === 'codex');
  assert.deepStrictEqual(ids(out), ['b']);
  // An empty kept set (as `Array.prototype.filter` would return) stays empty.
  assert.deepStrictEqual(sf.filterWithAncestors(all, () => false), []);
});

test('an unmatched program is dropped whole, and malformed input never throws', () => {
  const all = [programEm('p1', { agentType: 'claude' }), programLane('p1', 't1', { agentType: 'claude' })];
  assert.deepStrictEqual(sf.filterWithAncestors(all, () => false), [], 'no match, no ancestors');
  assert.deepStrictEqual(sf.filterWithAncestors(undefined, () => true), []);
  assert.doesNotThrow(() => sf.filterWithAncestors([['a'], [null, null]], () => false));
});
