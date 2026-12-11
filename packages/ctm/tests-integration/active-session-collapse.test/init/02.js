// @test-inputs: ../../../public/js/core/program-groups.js ../../../public/js/core/worker-tree.js ../../../public/js/core/active-session-tree.js
'use strict';
const S = require('../state');
const loadPre = require('../parts/01-load-pre');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');



test('default null filter renders the same ids and no filter state', () => {
  const { context, list } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  context.renderSessionList(true);
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), null);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html).sort(), ['box-a-1', 'box-a-2', 'loc-1', 'loc-2', 'mbp-1']);
  assert.ok(!sel.classList.contains('computer-filtered'));
  assert.strictEqual(sel.title, 'Sort active sessions');
});

test('filter m-box-a shows only box-a rows and counts; filter "" shows only local rows', () => {
  const { context, list } = loadPre.computerFixture();
  vm.runInContext("currentActiveComputerFilter = 'm-box-a'", context);
  context.renderSessionList(true);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html).sort(), ['box-a-1', 'box-a-2']);
  assert.match(list.html, /Running \(1\)/);
  assert.match(list.html, /Idle \(1\)/);
  assert.doesNotMatch(list.html, /Idle \(2\)|Idle \(3\)/);
  vm.runInContext("currentActiveComputerFilter = ''", context);
  context.renderSessionList(true);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html).sort(), ['loc-1', 'loc-2']);
});

test('setActiveSort(computer:*) routes to the filter, keeps sort + sort pref, resets select.value', () => {
  const { context, list, savedPrefs } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  context.setActiveSort('by_project');
  savedPrefs.length = 0;
  sel.value = 'computer:m-box-a';
  context.setActiveSort('computer:m-box-a');
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), 'm-box-a');
  assert.strictEqual(vm.runInContext('currentActiveSort', context), 'by_project');
  assert.deepStrictEqual(savedPrefs.map(p => [p.key, p.value]), [['active_computer_filter', 'm-box-a']]);
  assert.strictEqual(sel.value, 'by_project');
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html).sort(), ['box-a-1', 'box-a-2']);
  assert.ok(sel.classList.contains('computer-filtered'));
  assert.strictEqual(sel.title, 'Sort active sessions · showing Box A only');
  context.setActiveSort('computer:');
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), '');
  context.setActiveSort('computer:*');
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), null);
  assert.deepStrictEqual(savedPrefs.map(p => p.key), ['active_computer_filter', 'active_computer_filter', 'active_computer_filter']);
  assert.strictEqual(loadPre.renderedSessionIds(list.html).length, 5);
});

test('the live optgroup lists All computers, Local, Laptop A, Box A with one check', () => {
  const { context } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  context.renderSessionList(true);
  assert.strictEqual(sel.groups.length, 1);
  assert.strictEqual(sel.groups[0].label, 'Computers');
  assert.deepStrictEqual(sel.groups[0].children.map(o => [o.value, o.text]), [
    ['computer:*', '✓ All computers'], ['computer:', 'Local'], ['computer:m-box-a', 'Box A'], ['computer:m-laptop-a', 'Laptop A'],
  ]);
  context.setActiveSort('computer:m-box-a');
  assert.deepStrictEqual(sel.groups[0].children.map(o => o.text), ['All computers', 'Local', '✓ Box A', 'Laptop A']);
});

test('no optgroup for a single local machine; a filter on an emptied machine keeps its option', () => {
  const { context } = loadPre.computerFixture();
  for (const id of ['mbp-1', 'box-a-1', 'box-a-2']) context.state.sessions.delete(id);
  const sel = loadPre.installFakeSortSelect(context);
  context.renderSessionList(true);
  assert.strictEqual(sel.groups.length, 0);
  vm.runInContext("currentActiveComputerFilter = 'm-box-a'", context);
  context.renderSessionList(true);
  assert.deepStrictEqual(sel.groups[0].children.map(o => o.text), ['All computers', 'Local', '✓ m-box-a']);
  assert.deepStrictEqual(loadPre.renderedSessionIds(context.document.getElementById('session-list').html), []);
});

test('the real loadPrefs restore block restores the filter; stored by_computer falls back to by_activity', () => {
  const { context } = loadPre.computerFixture();
  const html = S.readDashboardClientSourceMasked(path.join(S.__dirname, '..')).source;
  const a0 = html.indexOf('// Restore Active Sessions sort + expand prefs.');
  const b0 = html.indexOf('// Lifecycle hydrate the per-parent worker-group toggle state.', a0);
  assert.ok(a0 > 0 && b0 > a0, 'expected the loadPrefs active-sort restore block');
  const select = { value: 'by_activity' };
  const realGet = context.document.getElementById;
  context.document.getElementById = (id) => (id === 'active-sort' ? select : realGet(id));
  const restore = vm.runInContext(`(function (prefs) {\n${html.slice(a0, b0)}\n})`, context, { filename: 'index.html#loadPrefs-restore' });
  restore({ active_sort: 'by_computer', active_computer_filter: 'm-box-a' });
  assert.strictEqual(vm.runInContext('currentActiveSort', context), 'by_activity');
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), 'm-box-a');
  restore({ active_sort: 'by_project', active_computer_filter: '' });
  assert.strictEqual(vm.runInContext('currentActiveSort', context), 'by_project');
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), '');
  restore({});
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), null);
  restore({ active_computer_filter: 5 });
  assert.strictEqual(vm.runInContext('currentActiveComputerFilter', context), null);
});

test('the optgroup is not rewritten while the signature is unchanged', () => {
  const { context, add } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  context.renderSessionList(true);
  const first = sel.groups[0];
  const rewrites = sel.rewrites;
  context.renderSessionList(true);
  context.renderSessionList(true);
  assert.strictEqual(sel.groups[0], first);
  assert.strictEqual(sel.rewrites, rewrites);
  add('new-1', 'idle', 'm-new', 'New box', 10);
  context.renderSessionList(true);
  assert.notStrictEqual(sel.groups[0], first, 'a new machine rewrites the group');
});

test('a hostile machineName is inert option text (new Option, never innerHTML)', () => {
  const { context, add } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  const evil = '"><img src=x onerror=alert(1)>';
  add('evil-1', 'idle', 'm-evil', evil, 10);
  context.renderSessionList(true);
  const opt = sel.groups[0].children.find(o => o.value === 'computer:m-evil');
  assert.ok(opt && opt.text === evil, 'text is carried verbatim as a string, not parsed');
  assert.ok(!('innerHTML' in sel.groups[0]), 'no innerHTML on the optgroup');
  const src = S.readDashboardClientSourceMasked(path.join(S.__dirname, '..')).source;
  const fn = src.slice(src.indexOf('function syncActiveComputerMenu'), src.indexOf('function activeListSessionCount'));
  assert.doesNotMatch(fn, /innerHTML/);
  assert.doesNotMatch(fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'active-session-groups.js'), 'utf8'), /innerHTML/);
});
S.RECENT_ROWS = [
  { id: 'r-loc', project: '/p', isEmpty: false },
  { id: 'r-mbp', project: '/p', isEmpty: false, machine: 'm-laptop-a', machineName: 'Laptop A' },
  { id: 'r-box-a', project: '/p', isEmpty: false, machine: 'm-box-a', machineName: 'Box A' },
];

test('setActiveComputerFilter re-renders both lists; Recent keeps only that computer', () => {
  const { context, list } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  loadPre.loadRecentFilterGlue(context);
  const recent = () => context._applyRecentSidebarFilters(S.RECENT_ROWS).map(r => r.id);
  assert.deepStrictEqual(recent(), ['r-loc', 'r-mbp', 'r-box-a']);
  context.setActiveComputerFilter('m-laptop-a');
  assert.deepStrictEqual(recent(), ['r-mbp']);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['mbp-1']);
  assert.strictEqual(sel.recentRefreshes, 1);
  context.setActiveComputerFilter('');
  assert.deepStrictEqual(recent(), ['r-loc']);
  context.setActiveComputerFilter(null);
  assert.deepStrictEqual(recent(), ['r-loc', 'r-mbp', 'r-box-a']);
});

test('both mounts hold exactly one escaped chip while filtered, and are empty for null', () => {
  const { context, add } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  const evil = '"><img src=x onerror=alert(1)>';
  add('evil-1', 'idle', 'm-evil', evil, 10);
  context.renderSessionList(true);
  const mounts = Object.values(sel.chipMounts);
  assert.ok(mounts.every(m => m.innerHTML === ''));
  context.setActiveComputerFilter('m-box-a');
  for (const m of mounts) {
    assert.strictEqual((m.innerHTML.match(/<button /g) || []).length, 1);
    assert.match(m.innerHTML, /class="computer-filter-chip"/);
    assert.match(m.innerHTML, /aria-label="Remove computer filter: Box A"/);
    assert.match(m.innerHTML, /onclick="setActiveComputerFilter\(null\)"/);
  }
  context.setActiveComputerFilter('m-evil');
  for (const m of mounts) {
    assert.doesNotMatch(m.innerHTML, /<img/);
    assert.match(m.innerHTML, /&quot;&gt;&lt;img/);
  }
  context.setActiveComputerFilter(null);
  assert.ok(mounts.every(m => m.innerHTML === ''));
});

test('an empty filtered Recent list says which computer, even without a search query', () => {
  const { context } = loadPre.computerFixture();
  const sel = loadPre.installFakeSortSelect(context);
  const rg = context.document.getElementById;
  context.document.getElementById = (id) => (id === 'this-device' ? null : rg(id));
  loadPre.loadRecentFilterGlue(context);
  context.renderSessionList(true);
  context.setActiveComputerFilter('m-box-a');
  const html = context.recentSearchEmptyHtml('No sessions found');
  assert.match(html, /Filters: .*computer Box A/);
  context.setActiveComputerFilter(null);
  assert.doesNotMatch(context.recentSearchEmptyHtml('No sessions found'), /Filters:/);
});