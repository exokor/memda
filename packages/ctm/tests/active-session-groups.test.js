'use strict';

// Active Sessions "Computers" grouping primitives (active-sessions-group-by-computer)
// The module is pure; it reads machine fields ONLY through session-commands.js's
// sessionMachineFacts / MACHINE_HEALTH_UNREACHABLE, which this test supplies as the real code.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const COMMANDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-commands.js'), 'utf8');
const MODULE_PATH = path.join(ROOT, 'public', 'js', 'core', 'active-session-groups.js');
const LABEL_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'machine-owner-label.js'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

// Load the real machine section, then the module, into one vm context (the browser's global scope).
const context = { escHtml: (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') };
vm.createContext(context);
// (B-CHIP): the browser loads machine-owner-label.js first; the module reads `CTMMachineLabel`.
vm.runInContext(LABEL_SOURCE, context, { filename: 'machine-owner-label.js' });
vm.runInContext(COMMANDS_SOURCE.slice(
  COMMANDS_SOURCE.indexOf('// ── Machine chip'),
  COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()'),
), context, { filename: 'session-commands.js#machine-chip' });
const mod = (() => {
  const script = `${fs.readFileSync(MODULE_PATH, 'utf8')}\n;({ ACTIVE_SORT_MODES, ACTIVE_LOCAL_COMPUTER_LABEL, normalizeActiveSort, activeSortIsGrouped, activeComputerGroupKey, activeComputerGroupLabels, compareActiveComputerGroups, activeComputerFilterPasses, activeComputerMenuModel, applyActiveComputerOptgroup, parseActiveComputerOptionValue, activeComputerFilterChipHtml, activeProjectHeaderHtml, activeGroupHeaderHtml, sortActiveGroupedSessions, activeHeaderCountsModel, activeHeaderCountsHtml, activeLiveFilterChipsHtml, syncActiveLiveFilterChips, clearActiveLiveFilter })`;
  return vm.runInContext(script, context, { filename: 'active-session-groups.js' });
})();

const row = (machine, machineName, extra = {}) => ({ meta: { ...(machine ? { machine } : {}), ...(machineName ? { machineName } : {}), ...extra } });
const jsArg = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/&/g, '\\x26').replace(/"/g, '\\x22').replace(/'/g, '\\x27').replace(/</g, '\\x3c').replace(/>/g, '\\x3e');

test('ACTIVE_SORT_MODES equals the #active-sort <option> values in index.html', () => {
  const select = INDEX_SOURCE.match(/<select id="active-sort"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(select, 'expected the #active-sort select');
  const values = Array.from(select[1].matchAll(/<option value="([^"]+)"/g)).map(m => m[1]);
  assert.deepStrictEqual(values, ['by_activity', 'tab_order', 'by_project']);
  assert.deepStrictEqual(Array.from(mod.ACTIVE_SORT_MODES), values);
});

test('normalizeActiveSort keeps each mode and coerces everything else to by_activity', () => {
  for (const mode of ['by_activity', 'tab_order', 'by_project']) assert.strictEqual(mod.normalizeActiveSort(mode), mode);
  for (const bad of ['x', undefined, 'by_computer', null, '']) assert.strictEqual(mod.normalizeActiveSort(bad), 'by_activity');
  assert.strictEqual(mod.activeSortIsGrouped('by_project'), true);
  assert.strictEqual(mod.activeSortIsGrouped('by_computer'), false);
  assert.strictEqual(mod.activeSortIsGrouped('by_activity'), false);
  assert.strictEqual(mod.activeSortIsGrouped('tab_order'), false);
});

test('activeComputerGroupKey is the trimmed hub machine id, empty for local', () => {
  assert.strictEqual(mod.activeComputerGroupKey({ meta: {} }), '');
  assert.strictEqual(mod.activeComputerGroupKey({ meta: { machine: 'abc' } }), 'abc');
  assert.strictEqual(mod.activeComputerGroupKey({ machine: ' abc ' }), 'abc');
});

test('labels -- Local, machineName, no id fallback, no collision suffix, snake_case', () => {
  const labels = mod.activeComputerGroupLabels([
    [1, row('', '')], [2, row('m-box-a', 'Box A')], [3, row('m-nameless', '')],
    [4, { meta: { machine: 'm-snake', machine_name: 'Snake Box' } }],
  ]);
  assert.strictEqual(labels.get(''), 'Local');
  assert.strictEqual(labels.get('m-box-a'), 'Box A');
  // A nameless row is never named by its id; the helper's own terminator is used.
  assert.strictEqual(labels.get('m-nameless'), 'another machine');
  assert.strictEqual(labels.get('m-snake'), 'Snake Box');
  // The server's labels are unique, so the client adds no key-slice collision suffix.
  const clash = mod.activeComputerGroupLabels([row('aaaaaa-1', 'box'), row('bbbbbb-2', 'box')]);
  assert.strictEqual(clash.get('aaaaaa-1'), 'box');
  assert.strictEqual(clash.get('bbbbbb-2'), 'box');
  // the first non-empty name among the group's rows wins
  assert.strictEqual(mod.activeComputerGroupLabels([row('m1', ''), row('m1', 'Late Name')]).get('m1'), 'Late Name');
});

test('(B-CHIP): a nameless peer meta names a machine, never an id', () => {
  const peer = mod.activeComputerGroupLabels([row('ctm-box-b-3456', '')]);
  const label = peer.get('ctm-box-b-3456');
  assert.strictEqual(label, 'another machine');
  assert.strictEqual(context.CTMMachineLabel.looksLikeMachineId(label), false, 'the raw id is never spoken');
});

test('order -- Local first, then label (case-insensitive, numeric), ties by key', () => {
  const entries = [row('m1', 'Laptop A'), row('m2', 'Box A'), row('m3', 'box10'), row('m4', 'box9'), row('', '')];
  const labels = mod.activeComputerGroupLabels(entries);
  const sorted = ['m1', 'm2', 'm3', 'm4', ''].sort((a, b) => mod.compareActiveComputerGroups(a, b, labels));
  // Case-insensitive + numeric labels: "Box A" < "box9" < "box10" < "Laptop A".
  assert.deepStrictEqual(sorted.map(k => labels.get(k)), ['Local', 'Box A', 'box9', 'box10', 'Laptop A']);
  const tie = mod.activeComputerGroupLabels([row('b', 'same'), row('a', 'same')]); // equal labels -> the key breaks the tie
  assert.deepStrictEqual(['b', 'a'].sort((x, y) => mod.compareActiveComputerGroups(x, y, tie)), ['a', 'b']);
  const noLabels = ['k2', 'k1'].sort((x, y) => mod.compareActiveComputerGroups(x, y, new Map([['k1', 'z'], ['k2', 'z']])));
  assert.deepStrictEqual(noLabels, ['k1', 'k2'], 'equal labels fall back to the key');
});

test('filter passes: null passes all, "" is local, id matches exactly', () => {
  const local = row('', ''); const boxA = row('m-box-a', 'Box A');
  assert.strictEqual(mod.activeComputerFilterPasses(local, null), true);
  assert.strictEqual(mod.activeComputerFilterPasses(boxA, null), true);
  assert.strictEqual(mod.activeComputerFilterPasses(local, ''), true);
  assert.strictEqual(mod.activeComputerFilterPasses(boxA, ''), false);
  assert.strictEqual(mod.activeComputerFilterPasses(boxA, 'm-box-a'), true);
  assert.strictEqual(mod.activeComputerFilterPasses(local, 'm-box-a'), false);
});

test('menu model order, single check, show rules, kept option for an emptied filter', () => {
  const entries = [row('', ''), row('', ''), row('m-laptop-a', 'Laptop A'), row('m-box-a', 'Box A'), row('m-box-a', 'Box A')];
  const m = mod.activeComputerMenuModel(entries, null);
  assert.strictEqual(m.show, true);
  assert.deepStrictEqual(Array.from(m.options.map(o => o.value)), ['computer:*', 'computer:', 'computer:m-box-a', 'computer:m-laptop-a']);
  assert.deepStrictEqual(Array.from(m.options.map(o => o.text)), ['✓ All computers', 'Local', 'Box A', 'Laptop A']);
  const s = mod.activeComputerMenuModel(entries, 'm-box-a');
  assert.deepStrictEqual(Array.from(s.options.map(o => o.text)), ['All computers', 'Local', 'Box A', '✓ Laptop A']);
  assert.strictEqual(s.options.filter(o => o.text.startsWith('✓')).length, 1);
  assert.strictEqual(mod.activeComputerMenuModel(entries, '').options[1].text, '✓ Local');
  assert.notStrictEqual(m.signature, s.signature);
  assert.strictEqual(mod.activeComputerMenuModel([row('', '')], null).show, false);
  const kept = mod.activeComputerMenuModel([row('', '')], 'm-gone', new Map([['m-gone', 'Old box']]));
  assert.strictEqual(kept.show, true);
  assert.deepStrictEqual(Array.from(kept.options.map(o => o.text)), ['All computers', 'Local', '✓ Old box']);
  assert.strictEqual(mod.activeComputerMenuModel([], 'm-gone').options[1].text, '✓ m-gone');
});

test('parseActiveComputerOptionValue', () => {
  assert.strictEqual(mod.parseActiveComputerOptionValue('computer:*'), null);
  assert.strictEqual(mod.parseActiveComputerOptionValue('computer:'), '');
  assert.strictEqual(mod.parseActiveComputerOptionValue('computer:m-box-a'), 'm-box-a');
  for (const v of ['by_project', '', undefined, null, 5]) assert.strictEqual(mod.parseActiveComputerOptionValue(v), undefined);
});

test('hostile machine name stays plain text in the model (no markup is produced)', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const m = mod.activeComputerMenuModel([row('m-e', evil), row('', '')], null);
  assert.ok(m.options.some(o => o.text === evil));
  // The module now owns exactly one DOM painter (the live-filter chips); this model stays plain text, so the whole file still has a single escaped `innerHTML =` write.
  assert.strictEqual((fs.readFileSync(MODULE_PATH, 'utf8').match(/\.innerHTML\s*=/g) || []).length, 1);
});

test('project header moved into the module keeps its markup and aria text', () => {
  const html = mod.activeProjectHeaderHtml({ key: '/p', label: '', count: 1, collapsed: false, hasActive: false, iconHtml: '<i></i>', escHtml: context.escHtml, jsArg });
  assert.strictEqual(html, `<button type="button" class="session-group-sep project-sep" data-project-key="/p" title="/p" aria-expanded="true" aria-label="Collapse (no project) project group, 1 active session" onclick="toggleActiveProjectGroup('/p', event)"><span class="project-sep-chevron" aria-hidden="true">▾</span><i></i><span class="project-sep-label">(no project)</span><span class="project-sep-count">1</span></button>`);
});

test('activeComputerFilterChipHtml markup and escaping', () => {
  const html = mod.activeComputerFilterChipHtml({ label: 'Box A', escHtml: context.escHtml });
  assert.strictEqual(html, '<button type="button" class="computer-filter-chip" aria-label="Remove computer filter: Box A" title="Showing only Box A \u2014 click to show all computers" onclick="setActiveComputerFilter(null)"><span class="computer-filter-chip-label">\u25c8 Box A</span><span class="computer-filter-chip-x" aria-hidden="true">\u2715</span></button>');
  const evil = mod.activeComputerFilterChipHtml({ label: '"><img src=x onerror=alert(1)>', escHtml: context.escHtml });
  assert.doesNotMatch(evil, /<img/);
  assert.match(evil, /&quot;&gt;&lt;img/);
});

test('machine-chip-close: a long "name (instance id)" label shows the name; the full label stays in title/aria', () => {
  const html = mod.activeComputerFilterChipHtml({ label: 'node-77 (ctm-node-77-3456)', escHtml: context.escHtml });
  assert.match(html, /<span class="computer-filter-chip-label">\u25c8 node-77<\/span>/);
  assert.match(html, /aria-label="Remove computer filter: node-77 \(ctm-node-77-3456\)"/);
  assert.match(html, /title="Showing only node-77 \(ctm-node-77-3456\) /);
  // the \u2715 is its own element after the label, never inside the ellipsized text run
  assert.match(html, /<\/span><span class="computer-filter-chip-x" aria-hidden="true">\u2715<\/span><\/button>$/);
});

test('machine-chip-close: CSS ellipsizes only the label; the \u2715 never shrinks', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
  const rule = (sel) => { const m = css.match(new RegExp('\\n\\s*' + sel.replace(/[.#]/g, '\\$&') + ' \\{([^}]*)\\}')); assert.ok(m, 'missing rule ' + sel); return m[1]; };
  const chip = rule('.computer-filter-chip');
  assert.doesNotMatch(chip, /text-overflow/, 'the button must not ellipsize its whole text (that clipped the \u2715)');
  assert.match(rule('.computer-filter-chip-label'), /min-width:0[\s\S]*text-overflow:ellipsis/);
  assert.match(rule('.computer-filter-chip-x'), /flex:0 0 auto/);
});

// --- (live-filter-visibility): the Recent Sessions filters named in the Active header; synthetic ids only (ctm-SYNTH-...).
const Q_OPEN = '⌕ “', Q_CLOSE = '”', LABEL = (t) => '<span class="computer-filter-chip-label">' + t + '</span>';
const chips = (o) => mod.activeLiveFilterChipsHtml(Object.assign({ escHtml: context.escHtml }, o));
const browserSandbox = (g) => {
  const s = Object.assign({ window: null }, g); s.window = s; vm.createContext(s);
  vm.runInContext(fs.readFileSync(MODULE_PATH, 'utf8'), s, { filename: 'active-session-groups.js' }); return s;
};
test('no filter in effect paints no chip', () => {
  assert.strictEqual(chips({ query: '', projectLabel: '', agentLabel: '' }), '');
  assert.strictEqual(chips({}), '');
});
test('one chip per filter, ordered query/project/agent, each clearing its own filter', () => {
  const q = chips({ query: 'oss' });
  assert.match(q, /^<button type="button" class="computer-filter-chip live-filter-chip" data-live-filter="query"/);
  assert.ok(q.includes(LABEL(Q_OPEN + 'oss' + Q_CLOSE)) && q.includes('onclick="clearActiveLiveFilter(\'query\')"'));
  assert.ok(q.includes('aria-label="Remove search filter: ' + Q_OPEN + 'oss' + Q_CLOSE + '"') && q.includes('title="Active Sessions are also filtered by the Recent Sessions search — click to clear"'));
  const all = chips({ query: 'oss', projectLabel: '~/ws/alpha', agentLabel: 'Claude Code' });
  assert.strictEqual((all.match(/<button/g) || []).length, 3);
  assert.deepStrictEqual(Array.from(all.matchAll(/data-live-filter="([^"]+)"/g)).map((m) => m[1]), ['query', 'project', 'agent']);
  assert.deepStrictEqual(Array.from(all.matchAll(/clearActiveLiveFilter\('([^']+)'\)/g)).map((m) => m[1]), ['query', 'project', 'agent']);
  assert.ok(all.includes(LABEL('project ~/ws/alpha')) && all.includes(LABEL('agent Claude Code')) && all.includes('Recent Sessions project filter — click to clear') && all.includes('Recent Sessions agent filter — click to clear'));
});
test('a hostile query is escaped in label/aria-label/title; a long query shows 24 chars + …', () => {
  const h = chips({ query: '<img src=x onerror=alert(1)>"\'' });
  assert.doesNotMatch(h, /<img|onerror=alert\(1\)>/);
  assert.ok(h.includes(LABEL(Q_OPEN + '&lt;img src=x onerror=alert' + '…' + Q_CLOSE)) && h.includes('aria-label="Remove search filter: ' + Q_OPEN + '&lt;img src=x onerror=alert(1)&gt;&quot;\'' + Q_CLOSE + '"'));
  const c = chips({ query: 'x'.repeat(60) });
  assert.ok(c.includes(LABEL(Q_OPEN + 'x'.repeat(24) + '…' + Q_CLOSE)) && c.includes('aria-label="Remove search filter: ' + Q_OPEN + 'x'.repeat(60) + Q_CLOSE + '"'));
});
test('activeComputerFilterPasses keys on meta.machine, never the owner/origin instance ids', () => {
  assert.strictEqual(mod.activeComputerFilterPasses({ meta: { machine: '', machineSelf: true, machineName: 'Box A', ownerInstanceId: 'ctm-SYNTH-3456-0af8ad', originInstanceId: 'ctm-SYNTH-3456' } }, ''), true);
  assert.strictEqual(mod.activeComputerFilterPasses({ meta: { machine: '', ownerInstanceId: 'ctm-SYNTH-3456', originInstanceId: 'ctm-SYNTH-3456' } }, ''), true);
  assert.strictEqual(mod.activeComputerFilterPasses({ meta: { machine: 'ctm-SYNTH-3456' } }, ''), false);
});
test('sync derives labels and writes only on change; clearActiveLiveFilter clears exactly one filter', () => {
  const el = { innerHTML: '' }, calls = [];
  const s = browserSandbox({ document: { getElementById: (id) => (id === 'active-live-filter-chip' ? el : null) }, escHtml: context.escHtml,
    CtmFsPath: { shortenHome: (p) => '~' + p.slice(14), flavorForPath: () => 'unix' }, SessionSearchUtils: { recentAgentFilterLabel: (a) => 'AGENT(' + a + ')' },
    clearSearchInput: () => calls.push('q'), setProjectFilter: (v) => calls.push('p:' + v), setAgentFilter: (v) => calls.push('a:' + v), renderSessionList: () => calls.push('r') });
  s.syncActiveLiveFilterChips({}); assert.strictEqual(el.innerHTML, '');
  s.syncActiveLiveFilterChips({ query: 'oss', project: '/Users/example/a', agent: 'claude' });
  assert.ok(el.innerHTML.includes(LABEL(Q_OPEN + 'oss' + Q_CLOSE)) && el.innerHTML.includes(LABEL('project ~/a')) && el.innerHTML.includes(LABEL('agent AGENT(claude)')));
  let writes = 0, store = el.innerHTML;
  Object.defineProperty(el, 'innerHTML', { get: () => store, set(v) { writes += 1; store = v; }, configurable: true });
  s.syncActiveLiveFilterChips({ query: 'oss', project: '/Users/example/a', agent: 'claude' }); assert.strictEqual(writes, 0);
  s.syncActiveLiveFilterChips({ query: 'oss2', project: '/Users/example/a', agent: 'claude' }); assert.strictEqual(writes, 1);
  s.clearActiveLiveFilter('project'); s.clearActiveLiveFilter('query'); s.clearActiveLiveFilter('agent'); s.clearActiveLiveFilter('bogus');
  assert.deepStrictEqual(calls, ['p:', 'r', 'q', 'r', 'a:', 'r', 'r']);
  assert.doesNotThrow(() => { browserSandbox({}).syncActiveLiveFilterChips({ query: 'x' }); browserSandbox({}).clearActiveLiveFilter('q'); });
});
// --- Active Sessions title badges ---
// The fixture builders mirror the census wire shape: status under meta by the test's own statusOf,
// program role under meta.program, native items under meta.native_subagents, background tasks under
// _statusRow.backgroundWork.tasks (js/background-work.js).
const hcEntry = (id, opts = {}) => [id, Object.assign({
  meta: Object.assign(
    { cls: opts.cls || 'running' },
    opts.role ? { program: { role: opts.role } } : {},
    opts.worker ? { agentRole: 'worker' } : {},
    opts.native ? { native_subagents: { items: opts.native } } : {},
  ),
}, opts.bg ? { _statusRow: { backgroundWork: { tasks: opts.bg } } } : {})];
const HC_DEPS = {
  statusOf: (s) => ({ cls: s.meta.cls }),
  isWorker: (s) => s.meta.agentRole === 'worker',
};

test('hub fixture -- 19 running sessions, 15 running agents, one subagent deduped', () => {
  const entries = [];
  entries.push(hcEntry('em', { role: 'em' }));
  for (let i = 0; i < 7; i += 1) {
    entries.push(hcEntry('tl' + i, i === 0
      ? { role: 'tl', native: [{ key: 'claude:abc', status: 'running' }], bg: [{ type: 'subagent', id: 'abc', label: 'Finish pre-release' }] }
      : { role: 'tl' }));
  }
  for (let i = 0; i < 11; i += 1) entries.push(hcEntry('plain' + i));
  entries.push(hcEntry('worker1', { worker: true }));
  for (let i = 0; i < 9; i += 1) entries.push(hcEntry('sh' + i, { cls: 'idle', bg: [{ type: 'shell', id: 's' + i }] }));
  for (let i = 0; i < 4; i += 1) entries.push(hcEntry('tm' + i, { cls: 'idle', bg: [{ type: 'terminal', id: 't' + i }] }));

  const model = mod.activeHeaderCountsModel(entries, HC_DEPS);
  assert.deepStrictEqual({ ...model.sessions }, { total: 19, em: 1, tl: 7, other: 11 });
  assert.strictEqual(model.agents.workers, 1);
  assert.strictEqual(model.agents.subagents, 1);
  assert.deepStrictEqual({ ...model.agents.tasks }, { shell: 9, terminal: 4, subagent: 0, other: 0 });
  assert.strictEqual(model.agents.deduped, 1);
  assert.strictEqual(model.agents.total, 15);
});

test('a subagent task with no matching native item counts once; an unknown type lands in other', () => {
  const model = mod.activeHeaderCountsModel([
    hcEntry('a', { cls: 'idle', bg: [{ type: 'subagent', id: 'zzz' }, { type: 'mystery', id: 'q' }] }),
  ], HC_DEPS);
  assert.deepStrictEqual({ ...model.agents.tasks }, { shell: 0, terminal: 0, subagent: 1, other: 1 });
  assert.strictEqual(model.agents.deduped, 0);
  assert.strictEqual(model.agents.total, 2);
});

test('non-running classes, non-running native items and meta-less entries are never counted', () => {
  const entries = [
    hcEntry('run', { role: 'tl' }),
    hcEntry('wait', { cls: 'waiting' }),
    hcEntry('idle', { cls: 'idle' }),
    hcEntry('exit', { cls: 'exited' }),
    hcEntry('wrun', { worker: true }),
    hcEntry('wwait', { worker: true, cls: 'waiting' }),
    hcEntry('nat', { cls: 'idle', native: [{ key: 'claude:x', status: 'unknown' }, { key: 'claude:y', status: 'done' }] }),
    { id: 'nometa' },
    null,
    ['bare', { meta: { cls: 'running' } }],
  ];
  const model = mod.activeHeaderCountsModel(entries, HC_DEPS);
  assert.deepStrictEqual({ ...model.sessions }, { total: 2, em: 0, tl: 1, other: 1 });
  // only the running worker is an agent; its waiting twin is not
  assert.strictEqual(model.agents.total, 1);
  assert.strictEqual(model.agents.workers, 1);
  assert.strictEqual(model.agents.subagents, 0);
  assert.strictEqual(mod.activeHeaderCountsModel([], HC_DEPS).sessions.total, 0);
});

test('(header total): top.total counts meta-bearing non-worker entries; workers and meta-less rows do not', () => {
  const entries = [
    hcEntry('run', { cls: 'running' }),
    hcEntry('idle1', { cls: 'idle' }),
    hcEntry('exited1', { cls: 'exited' }),
    hcEntry('worker1', { worker: true }),
    { id: 'nometa' },
    null,
  ];
  const model = mod.activeHeaderCountsModel(entries, HC_DEPS);
  assert.strictEqual(model.top.total, 3, 'one running + two idle top-level sessions');
  assert.strictEqual(model.sessions.total, 1);
  assert.strictEqual(model.agents.workers, 1);
  assert.strictEqual(mod.activeHeaderCountsModel([], HC_DEPS).top.total, 0);
  assert.strictEqual(mod.activeHeaderCountsModel(undefined, HC_DEPS).top.total, 0);
});

test('(header total): the total pill leads the row, pluralizes on N, and keeps the exact number above 99', () => {
  const html = mod.activeHeaderCountsHtml({
    top: { total: 3 },
    sessions: { total: 1, em: 0, tl: 1, other: 0 },
    agents: { total: 1, workers: 1 },
  }, { escHtml: context.escHtml });
  assert.ok(html.startsWith('<span class="active-count active-count-total'), 'the total pill is the first pill');
  assert.ok(html.indexOf('active-count-total') < html.indexOf('active-count-sessions') && html.indexOf('active-count-sessions') < html.indexOf('active-count-agents'),
    'order is total, sessions, agents');
  assert.match(html, /^<span class="active-count active-count-total" aria-label="3 sessions: 1 running" title="3 sessions: 1 running">3<\/span>/);
  assert.doesNotMatch(html, /active-count-total[^>]*aria-hidden/, 'no glyph on the total pill');

  const singular = mod.activeHeaderCountsHtml({ top: { total: 1 }, sessions: { total: 0 }, agents: { total: 0 } }, { escHtml: context.escHtml });
  assert.match(singular, /^<span class="active-count active-count-total" aria-label="1 session" title="1 session">1<\/span>/);

  const zero = mod.activeHeaderCountsHtml({ top: { total: 0 }, sessions: { total: 0 }, agents: { total: 0 } }, { escHtml: context.escHtml });
  assert.match(zero, /^<span class="active-count active-count-total is-zero" aria-label="0 sessions" title="0 sessions">0<\/span>/);

  const missing = mod.activeHeaderCountsHtml({ sessions: { total: 0 }, agents: { total: 0 } }, { escHtml: context.escHtml });
  assert.match(missing, /^<span class="active-count active-count-total is-zero" aria-label="0 sessions"/);

  const big = mod.activeHeaderCountsHtml({ top: { total: 150 }, sessions: { total: 150 }, agents: { total: 0 } }, { escHtml: context.escHtml });
  assert.match(big, /^<span class="active-count active-count-total" aria-label="150 sessions: 150 running" title="150 sessions: 150 running">99\+<\/span>/);
});

test('zero renders is-zero, >99 renders 99+, no live region, and the exact number stays in the name', () => {
  const zero = mod.activeHeaderCountsHtml({ top: { total: 0 }, sessions: { total: 0 }, agents: { total: 0 } }, { escHtml: context.escHtml });
  assert.match(zero, /class="active-count active-count-total is-zero"/);
  assert.match(zero, /class="active-count active-count-sessions is-zero"/);
  assert.match(zero, /class="active-count active-count-agents is-zero"/);
  assert.match(zero, /aria-label="0 sessions" title="0 sessions">0<\/span>/);
  assert.match(zero, /aria-label="0 running sessions" title="0 running sessions">0<\/span>/);
  assert.match(zero, /aria-label="0 running agents" title="0 running agents"><span aria-hidden="true">⚙<\/span> 0<\/span>/);
  assert.doesNotMatch(zero, /aria-live|role=/);

  const big = mod.activeHeaderCountsHtml({
    top: { total: 150 },
    sessions: { total: 150, em: 12, tl: 60, other: 78 },
    agents: { total: 150, workers: 3, subagents: 2, tasks: { shell: 100, terminal: 45, subagent: 0, other: 0 } },
  }, { escHtml: context.escHtml });
  assert.match(big, /aria-label="150 sessions: 150 running"/);
  assert.match(big, /aria-label="150 running sessions: 12 super agents · 60 leads · 78 other"/);
  assert.match(big, /title="150 running agents: 3 workers · 2 subagents · 100 shells · 45 terminals"/);
  assert.strictEqual((big.match(/99\+<\/span>/g) || []).length, 3);
  assert.doesNotMatch(big, /is-zero|aria-live|role=/);
});

test('zero parts are omitted from the breakdown, each part pluralizes on its own count', () => {
  const g = mod.activeHeaderCountsHtml({
    sessions: { total: 2, em: 1, tl: 0, other: 1 },
    agents: { total: 3, workers: 1, subagents: 1, tasks: { shell: 1, terminal: 0, subagent: 0, other: 0 } },
  }, { escHtml: context.escHtml });
  assert.match(g, /aria-label="2 running sessions: 1 super agent · 1 other"/);
  assert.match(g, /aria-label="3 running agents: 1 worker · 1 subagent · 1 shell"/);
  assert.doesNotMatch(g, /\b0 leads?\b|\b0 super agents?\b|\b0 terminals|\b0 shells|\b0 other\b/);
  assert.match(g, /<span aria-hidden="true">⚙<\/span> 3<\/span>/);
  const many = mod.activeHeaderCountsHtml({
    sessions: { total: 4 },
    agents: { total: 6, workers: 2, subagents: 3, tasks: { shell: 0, terminal: 1, subagent: 0, other: 0 } },
  }, { escHtml: context.escHtml });
  assert.match(many, /aria-label="6 running agents: 2 workers · 3 subagents · 1 terminal"/);
});

test('aria-label and title carry escHtml output, never raw markup', () => {
  const seen = [];
  const html = mod.activeHeaderCountsHtml({ top: { total: 0 }, sessions: { total: 0 }, agents: { total: 0 } }, {
    escHtml: (v) => { seen.push(String(v)); return 'ESC(' + String(v).replace(/"/g, '&quot;') + ')'; },
  });
  assert.deepStrictEqual(seen, ['0 sessions', '0 sessions', '0 running sessions', '0 running sessions', '0 running agents', '0 running agents']);
  assert.match(html, /aria-label="ESC\(0 sessions\)" title="ESC\(0 sessions\)"/);
  assert.match(html, /aria-label="ESC\(0 running sessions\)" title="ESC\(0 running sessions\)"/);
  assert.match(html, /title="ESC\(0 running agents\)"/);
});

test('meta: dedupe is per session -- a native key on A does not dedupe the same id on B', () => {
  const model = mod.activeHeaderCountsModel([
    hcEntry('a', { cls: 'idle', native: [{ key: 'claude:abc', status: 'running' }] }),
    hcEntry('b', { cls: 'idle', bg: [{ type: 'subagent', id: 'abc' }] }),
  ], HC_DEPS);
  assert.strictEqual(model.agents.subagents, 1);
  assert.strictEqual(model.agents.tasks.subagent, 1);
  assert.strictEqual(model.agents.deduped, 0);
  assert.strictEqual(model.agents.total, 2);
});

test('wiring: the span sits between the h3 and the broom, and both call sites bracket the render', () => {
  const html = INDEX_SOURCE;
  assert.match(html, /<h3 style="[^"]*white-space:nowrap[^"]*">Active Sessions<\/h3><span id="active-header-counts" class="active-header-counts"><\/span>/);
  const renderStart = html.indexOf('function renderSessionList(force) {');
  const pinUiIdx = html.indexOf('const pinUi = globalThis.CTMActiveSessionPin, totalSessions = sessions.length;');
  const callIdx = html.indexOf('_activeHeaderCountEntries = sessions;');
  const emptyReturnIdx = html.indexOf('if (totalSessions === 0) {', renderStart);
  assert.ok(renderStart > -1 && pinUiIdx > renderStart, 'the cache/paint must sit in renderSessionList after the filters');
  assert.ok(callIdx > pinUiIdx, 'the cache assignment comes first');
  assert.ok(html.indexOf('syncActiveHeaderCounts(sessions);', callIdx) > callIdx, 'the paint follows the cache');
  assert.ok(emptyReturnIdx > callIdx, 'the paint must precede the empty-list return');
  const refreshStart = html.indexOf('function refreshSessionStatusTags(opts) {');
  const refreshCall = html.indexOf('if (_activeHeaderCountEntries) syncActiveHeaderCounts(_activeHeaderCountEntries);', refreshStart);
  const refreshEnd = html.indexOf('return anyClassChanged || tabClassChanged;', refreshStart);
  assert.ok(refreshStart > -1 && refreshCall > refreshStart && refreshEnd > refreshCall, 'the status tick repaints the badges before it returns');
  assert.match(html, /activeHeaderCountsModel\(entries, \{ statusOf: getSessionStatus, isWorker: _isWorkerSession \}\)/);
});

// --- pinned-session model (appended: partition / visibility budget / pin button) ---
(function () {
  const test = require('node:test');
  const assert = require('node:assert');
  const pinModel = require('../public/js/core/active-session-groups');
  const partition = pinModel.partitionActivePinnedSessions;
  const select = pinModel.selectActivePinnedSessions;
  const buttonHtml = pinModel.activeSessionPinButtonHtml;

  const idOf = (entry) => entry[0];
  const mk = (id, meta) => [id, { id: id, meta: Object.assign({}, meta || {}) }];
  const opts = (comparePinned) => ({
    isPinned: (s) => s.meta.lifecyclePinned === true,
    isWorker: (s) => s.meta.agentRole === 'worker',
    parentId: (s) => s.meta.parentAgentSessionId,
    comparePinned: comparePinned || ((a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0)),
  });
  const escHtml = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const jsArg = (v) => String(v == null ? '' : v)
    .replace(/\\/g, '\\\\').replace(/'/g, '\\x27').replace(/&/g, '\\x26')
    .replace(/</g, '\\x3C').replace(/>/g, '\\x3E').replace(/"/g, '\\x22');

  test('partition: pinned roots then their direct workers, input order preserved', () => {
    const entries = [
      mk('a', { lifecyclePinned: true, order: 2 }),
      mk('wa', { agentRole: 'worker', parentAgentSessionId: 'a' }),
      mk('b', { lifecyclePinned: true, order: 1 }),
      mk('wb', { agentRole: 'worker', parentAgentSessionId: 'b' }),
      mk('orphan', { agentRole: 'worker', parentAgentSessionId: 'nope' }),
      mk('c', {}),
      mk('wc', { agentRole: 'worker', parentAgentSessionId: 'c' }),
      mk('pw', { agentRole: 'worker', lifecyclePinned: true }),
    ];
    const before = JSON.stringify(entries);
    const out = partition(entries, opts());
    assert.deepStrictEqual(out.pinned.map(idOf), ['b', 'wb', 'a', 'wa']);
    assert.deepStrictEqual(out.regular.map(idOf), ['orphan', 'c', 'wc', 'pw']);
    assert.strictEqual(out.pinned[0], entries[2]);
    assert.strictEqual(out.pinned[1], entries[3]);
    assert.deepStrictEqual([...out.pinnedRootIds].sort(), ['a', 'b']);
    assert.deepStrictEqual([...out.pinnedIds], ['b', 'wb', 'a', 'wa']);
    assert.strictEqual(out.pinnedRootIds.size, 2);
    assert.strictEqual(out.pinned.length + out.regular.length, entries.length);
    assert.strictEqual(JSON.stringify(entries), before);
  });

  test('partition: comparator ties break on lexical id; empty and bare options are safe', () => {
    const out = partition([
      mk('z', { lifecyclePinned: true, order: 0 }),
      mk('a', { lifecyclePinned: true, order: 0 }),
      mk('m', { lifecyclePinned: true, order: -1 }),
    ], opts());
    assert.deepStrictEqual(out.pinned.map(idOf), ['m', 'a', 'z']);
    const empty = partition([], opts());
    assert.deepStrictEqual([empty.pinned, empty.regular, [...empty.pinnedIds], [...empty.pinnedRootIds]], [[], [], [], []]);
    const bare = partition([], {});
    assert.strictEqual(bare.pinned.length + bare.regular.length, 0);
  });

  test('partition: 1000 rows keep every entry exactly once and stay grouped', () => {
    const entries = [];
    let lastRoot = null;
    for (let i = 0; i < 1000; i += 1) {
      if (i % 100 === 0) {
        entries.push(mk('s' + i, { lifecyclePinned: true, order: 999 - i }));
        lastRoot = 's' + i;
      } else if (i % 37 === 0) {
        entries.push(mk('w' + i, { agentRole: 'worker', parentAgentSessionId: lastRoot }));
      } else if (i % 53 === 0) {
        entries.push(mk('pw' + i, { agentRole: 'worker', lifecyclePinned: true }));
      } else {
        entries.push(mk('s' + i, {}));
      }
    }
    const out = partition(entries, opts());
    const all = out.pinned.concat(out.regular).map(idOf);
    assert.strictEqual(all.length, 1000);
    assert.strictEqual(new Set(all).size, 1000);
    assert.ok(out.pinned.length > 10 && out.regular.length > 500);
    const roots = [];
    let currentRoot = null;
    for (const entry of out.pinned) {
      const meta = entry[1].meta;
      if (meta.agentRole === 'worker') {
        assert.strictEqual(meta.parentAgentSessionId, currentRoot);
      } else {
        assert.strictEqual(meta.lifecyclePinned, true);
        currentRoot = idOf(entry);
        roots.push(currentRoot);
      }
    }
    assert.strictEqual(new Set(roots).size, roots.length);
    assert.strictEqual(out.pinnedRootIds.size, roots.length);
    const orders = out.pinned.filter((e) => e[1].meta.agentRole !== 'worker').map((e) => e[1].meta.order);
    for (let k = 1; k < orders.length; k += 1) assert.ok(orders[k - 1] <= orders[k]);
    assert.ok(!out.regular.some((e) => e[1].meta.agentRole !== 'worker' && e[1].meta.lifecyclePinned === true));
    assert.ok(!out.regular.some((e) => e[1].meta.agentRole === 'worker' && out.pinnedRootIds.has(e[1].meta.parentAgentSessionId)));
  });

  test('select: filtering shows everything, otherwise pins are exempt from the budget', () => {
    const pins = [mk('p1', {}), mk('p2', {}), mk('p3', {})];
    const regular = [];
    for (let i = 0; i < 10; i += 1) regular.push(mk('r' + i, {}));
    const before = JSON.stringify([pins, regular]);

    const filtered = select(pins, regular, { limit: 3, activeId: null, filtering: true });
    assert.strictEqual(filtered.visible.length, 13);
    assert.strictEqual(filtered.hiddenCount, 0);

    const budgeted = select(pins, regular, { limit: 5, activeId: null, filtering: false });
    assert.deepStrictEqual(budgeted.visible.map(idOf), ['p1', 'p2', 'p3', 'r0', 'r1']);
    assert.strictEqual(budgeted.hiddenCount, 8);

    const overLimit = select(pins, regular, { limit: 2, activeId: null, filtering: false });
    assert.deepStrictEqual(overLimit.visible.map(idOf), ['p1', 'p2', 'p3']);
    assert.strictEqual(overLimit.hiddenCount, 10);

    const activeOutside = select([mk('p1', {})], regular, { limit: 3, activeId: 'r4', filtering: false });
    assert.deepStrictEqual(activeOutside.visible.map(idOf), ['p1', 'r0', 'r4']);
    assert.strictEqual(activeOutside.hiddenCount, 8);

    const activeInside = select([mk('p1', {})], regular, { limit: 3, activeId: 'r1', filtering: false });
    assert.deepStrictEqual(activeInside.visible.map(idOf), ['p1', 'r0', 'r1']);

    const noSlot = select([mk('p1', {}), mk('p2', {})], [mk('r0', {})], { limit: 2, activeId: 'r0', filtering: false });
    assert.deepStrictEqual(noSlot.visible.map(idOf), ['p1', 'p2', 'r0']);
    assert.strictEqual(noSlot.hiddenCount, 0);

    const noPins = select([], regular, { limit: 3, activeId: 'r4', filtering: false });
    assert.deepStrictEqual(noPins.visible.map(idOf), ['r0', 'r1', 'r4']);
    assert.strictEqual(noPins.hiddenCount, 7);

    const noMatch = select([], regular, { limit: 3, activeId: null, filtering: false });
    assert.deepStrictEqual(noMatch.visible.map(idOf), ['r0', 'r1', 'r2']);
    assert.notStrictEqual(noMatch.visible, regular);
    assert.strictEqual(JSON.stringify([pins, regular]), before);
  });

  test('pin button: hostile id and label are escaped, never interpolated as markup', () => {
    let escCalls = 0;
    let jsCalls = 0;
    const html = buttonHtml({
      id: '"><img src=x onerror=alert(1)>',
      label: '\'"><script>alert(1)</script>',
      providerLabel: 'claude',
      providerHtml: '<svg class="icon"></svg>',
      pinned: false,
      pending: false,
      escHtml: (v) => { escCalls += 1; return escHtml(v); },
      jsArg: (v) => { jsCalls += 1; return jsArg(v); },
    });
    assert.ok(html.startsWith('<button type="button" class="session-provider-pin"'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<script'));
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /data-session-pin="[^"]*"/);
    assert.match(html, /aria-label="Pin claude session [^"]* to top"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /aria-busy="false"/);
    assert.match(html, /aria-disabled="false"/);
    assert.match(html, /title="Pin to top"/);
    assert.ok(html.includes('event.stopPropagation();'));
    assert.ok(html.includes('window.CTMActiveSessionPin.toggle(\''));
    assert.ok(html.includes('<span class="session-pin-logo" aria-hidden="true"><svg class="icon"></svg></span>'));
    assert.ok(!html.includes('session-pin-badge'));
    assert.ok(escCalls >= 4);
    assert.strictEqual(jsCalls, 1);
  });

  test('pin button: pinned/pending state and tooltip are stable and deterministic', () => {
    const base = { id: 's1', label: 'Fix bug', providerLabel: 'codex', providerHtml: '<i></i>', escHtml: escHtml, jsArg: jsArg };
    const off = buttonHtml(Object.assign({}, base, { pinned: false, pending: false }));
    const on = buttonHtml(Object.assign({}, base, { pinned: true, pending: true }));
    assert.match(off, /aria-label="Pin codex session Fix bug to top"/);
    assert.match(off, /title="Pin to top"/);
    assert.match(on, /aria-pressed="true"/);
    assert.match(on, /aria-busy="true"/);
    assert.match(on, /aria-disabled="true"/);
    assert.match(on, /title="Unpin from top"/);
    assert.ok(on.includes('is-pinned') && on.includes('is-pending'));
    assert.ok(on.includes('session-pin-badge'));
    assert.strictEqual(buttonHtml(Object.assign({}, base, { pinned: true, pending: true })), on);
    const bare = buttonHtml({ id: 'x' });
    assert.match(bare, /aria-label="Pin session session session to top"/);
    assert.match(bare, /aria-pressed="false"/);
  });

  // The `opts.rootOf` root-budget path moved to `limitActiveSessionTree`
  // (public/js/core/active-session-tree.js) -- the tree knows a root's shape, this module does
  // not. The per-row budget below is the whole of this function now and stays byte-for-byte as it was.
  test('no rootOf -> the untouched per-row budget (pinned first, then regular up to limit)', () => {
    const entries = ['a1', 'a2', 'a3', 'a4', 'b', 'c', 'd'].map((id) => mk(id, {}));
    const before = JSON.stringify(entries);
    const perRow = select([], entries, { limit: 3, activeId: null, filtering: false });
    assert.deepStrictEqual(perRow.visible.map(idOf), ['a1', 'a2', 'a3']);
    assert.strictEqual(perRow.hiddenCount, 4);
    assert.strictEqual(JSON.stringify(entries), before);
    const filtered = select([], entries, { limit: 3, filtering: true });
    assert.strictEqual(filtered.visible.length, 7);
    assert.strictEqual(filtered.hiddenCount, 0);
    const pins = [mk('p1', {}), mk('p1w', {})];
    const regular = [mk('r1', {}), mk('r2', {}), mk('r3', {})];
    const out = select(pins, regular, { limit: 3, activeId: null, filtering: false });
    assert.deepStrictEqual(out.visible.map(idOf), ['p1', 'p1w', 'r1']);
    assert.strictEqual(out.hiddenCount, 2);
  });
})();

// --- pinned-session controller (appended) ---
(function () {
  const test = require('node:test');
  const assert = require('node:assert');
  const { createSessionPinController } = require('../public/js/session-pin');

  const deferred = () => {
    const box = {};
    box.promise = new Promise((resolve) => { box.resolve = resolve; });
    return box;
  };
  const ack = (id, pinned) => ({ ok: true, status: 200, data: { ok: true, sessionId: id, pinned: pinned } });

  function harness(options) {
    const opts = options || {};
    const session = opts.session || { id: 'a', name: 'Session A', meta: Object.assign({}, opts.meta || {}) };
    let world = opts.world || { sessions: new Map([[session.id, session]]) };
    const calls = { request: [], render: 0, requestList: 0, announce: [], reportError: [], capture: 0, restore: [], renderPending: null };
    const controller = createSessionPinController({
      getState: () => world,
      getPinned: (s) => s.meta.lifecyclePinned === true || s.meta.lifecycle_pinned === true,
      request: (id, pinned) => {
        calls.request.push({ id: id, pinned: pinned });
        return opts.onRequest ? opts.onRequest(id, pinned) : Promise.resolve(ack(id, pinned));
      },
      render: () => { calls.render += 1; calls.renderPending = controller.isPending(session.id); },
      requestList: () => { calls.requestList += 1; },
      captureFocus: () => { calls.capture += 1; return { id: session.id }; },
      restoreFocus: (token, o) => { calls.restore.push({ token: token, options: o }); },
      announce: (message) => calls.announce.push(message),
      reportError: (message) => calls.reportError.push(message),
    });
    return { controller: controller, calls: calls, session: session, setWorld: (next) => { world = next; } };
  }

  test('session pin: pending is set before the await, duplicates are not sent', async () => {
    const gate = deferred();
    let seen = null;
    const h = harness({ onRequest: (id, pinned) => { seen = { id: id, pinned: pinned }; return gate.promise; } });
    const first = h.controller.toggle('a');
    assert.strictEqual(typeof first.then, 'function');
    assert.strictEqual(h.controller.isPending('a'), true);
    assert.strictEqual(h.session.meta.lifecyclePinned, undefined, 'no optimistic pin');
    assert.strictEqual(h.calls.capture, 1);
    assert.strictEqual(h.calls.render, 1);
    assert.strictEqual(h.calls.renderPending, true);
    assert.deepStrictEqual(h.calls.request, [{ id: 'a', pinned: true }]);
    assert.strictEqual(await h.controller.toggle('a'), false);
    assert.strictEqual(h.calls.request.length, 1);
    gate.resolve(ack('a', true));
    assert.strictEqual(await first, true);
    assert.strictEqual(h.controller.isPending('a'), false);
    assert.deepStrictEqual(seen, { id: 'a', pinned: true });
    assert.strictEqual(h.session.meta.lifecyclePinned, true);
    assert.strictEqual(h.session.meta.lifecycle_pinned, true);
    assert.strictEqual(h.calls.requestList, 1);
    assert.strictEqual(h.calls.reportError.length, 0);
    assert.strictEqual(h.calls.restore[0].options.successful, true);
  });

  test('session pin: bad acks and rejections never mutate the authoritative flag', async () => {
    const shapeSession = { id: 'a', name: 'A', meta: { lifecycle_pinned: true } };
    const shape = harness({ session: shapeSession, onRequest: (id, pinned) => Promise.resolve({ ok: true, status: 200, data: { ok: true, sessionId: 'other', pinned: pinned } }) });
    assert.strictEqual(await shape.controller.toggle('a'), false);
    assert.strictEqual(shapeSession.meta.lifecycle_pinned, true);
    assert.strictEqual(shapeSession.meta.lifecyclePinned, undefined);
    assert.strictEqual(shape.calls.requestList, 1);
    assert.strictEqual(shape.calls.announce.length, 0);
    assert.strictEqual(shape.calls.reportError.length, 1);
    assert.ok(!/other|stack/i.test(shape.calls.reportError[0]));

    const server = harness({ session: { id: 'a', meta: { lifecyclePinned: true } }, onRequest: () => Promise.resolve({ ok: false, status: 500, data: { error: 'kaboom server text' } }) });
    assert.strictEqual(await server.controller.toggle('a'), false);
    assert.strictEqual(server.calls.requestList, 1);
    assert.ok(!/kaboom/.test(server.calls.reportError[0]));

    const auth = harness({ onRequest: () => Promise.resolve({ ok: false, status: 401, data: null }) });
    assert.strictEqual(await auth.controller.toggle('a'), false);
    assert.match(auth.calls.reportError[0], /Permission needed/);
    assert.strictEqual(auth.calls.restore[0].options.successful, false);

    const thrown = harness({ onRequest: () => Promise.reject(new Error('network down')) });
    assert.strictEqual(await thrown.controller.toggle('a'), false);
    assert.strictEqual(thrown.calls.requestList, 1);
    assert.strictEqual(thrown.session.meta.lifecyclePinned, undefined);
    assert.strictEqual(thrown.calls.announce.length, 0);
  });

  test('session pin: stale world or replaced session object is ignored, never mutated', async () => {
    const gate = deferred();
    const h = harness({ onRequest: () => gate.promise });
    const pending = h.controller.toggle('a');
    const replacement = { id: 'a', name: 'A2', meta: {} };
    h.setWorld({ sessions: new Map([['a', replacement]]) });
    gate.resolve(ack('a', true));
    assert.strictEqual(await pending, false);
    assert.strictEqual(replacement.meta.lifecyclePinned, undefined);
    assert.strictEqual(h.session.meta.lifecyclePinned, undefined);
    assert.strictEqual(h.calls.requestList, 1);
    assert.strictEqual(h.calls.announce.length, 0);

    const gate2 = deferred();
    const h2 = harness({ onRequest: () => gate2.promise });
    const pending2 = h2.controller.toggle('a');
    h2.setWorld({ sessions: new Map([['a', h2.session]]) });
    gate2.resolve(ack('a', true));
    assert.strictEqual(await pending2, false);
    assert.strictEqual(h2.session.meta.lifecyclePinned, undefined);
    assert.strictEqual(h2.calls.announce.length, 0);
  });

  test('session pin: malformed acknowledgements and newer authoritative updates are preserved', async () => {
    for (const data of [null, {}, { ok: true, sessionId: 'a', pinned: 'true' }, { ok: false, sessionId: 'a', pinned: true }, { ok: true, sessionId: 'a', pinned: false }]) {
      const h = harness({ onRequest: () => Promise.resolve({ ok: true, status: 200, data }) });
      assert.strictEqual(await h.controller.toggle('a'), false);
      assert.strictEqual(h.session.meta.lifecyclePinned, undefined);
      assert.strictEqual(h.calls.requestList, 1);
    }
    const gate = deferred();
    const h = harness({ onRequest: () => gate.promise });
    const waiting = h.controller.toggle('a');
    h.session.meta.lifecyclePinned = true; // a server broadcast arrives before the failed HTTP answer
    gate.resolve({ ok: false, status: 500, data: null });
    assert.strictEqual(await waiting, false);
    assert.strictEqual(h.session.meta.lifecyclePinned, true);
    for (const remove of [false, true]) {
      const row = { id: 'a', meta: {} };
      const world = { sessions: new Map([['a', row]]) };
      const delayed = deferred();
      const changed = harness({ session: row, world, onRequest: () => delayed.promise });
      const pending = changed.controller.toggle('a');
      const replacement = { id: 'a', meta: {} };
      if (remove) world.sessions.delete('a'); else world.sessions.set('a', replacement);
      delayed.resolve(ack('a', true));
      assert.strictEqual(await pending, false);
      assert.strictEqual(row.meta.lifecyclePinned, undefined);
      assert.strictEqual(replacement.meta.lifecyclePinned, undefined);
      assert.strictEqual(changed.calls.announce.length, 0);
    }
  });

  test('session pin: success writes both aliases, announces, resyncs; unpin clears both', async () => {
    const h = harness({ session: { id: 'a', name: 'Alpha', meta: { lifecycle_pinned: false } } });
    assert.strictEqual(await h.controller.toggle('a'), true);
    assert.strictEqual(h.session.meta.lifecyclePinned, true);
    assert.strictEqual(h.session.meta.lifecycle_pinned, true);
    assert.deepStrictEqual(h.calls.announce, ['Pinned Alpha to top']);
    assert.strictEqual(h.calls.requestList, 1);

    assert.strictEqual(await h.controller.toggle('a'), true);
    assert.strictEqual(h.session.meta.lifecyclePinned, false);
    assert.strictEqual(h.session.meta.lifecycle_pinned, false);
    assert.deepStrictEqual(h.calls.announce, ['Pinned Alpha to top', 'Unpinned Alpha from top']);
    assert.deepStrictEqual(h.calls.request, [{ id: 'a', pinned: true }, { id: 'a', pinned: false }]);
    assert.strictEqual(h.calls.restore.length, 2);
  });

  test('session pin: workers and missing rows are refused; independent rows run concurrently', async () => {
    const worker = harness({ session: { id: 'w', name: 'W', meta: { agentRole: 'worker' } } });
    const event = { stopPropagation: () => { event.stopped = true; } };
    assert.strictEqual(await worker.controller.toggle('w', event), false);
    assert.strictEqual(event.stopped, true);
    assert.strictEqual(await worker.controller.toggle('nope'), false);
    assert.strictEqual(await worker.controller.toggle(null), false);
    assert.strictEqual(worker.calls.request.length, 0);
    assert.strictEqual(worker.calls.render, 0);

    const rows = { a: { id: 'a', name: 'A', meta: {} }, b: { id: 'b', name: 'B', meta: {} } };
    const gates = { a: deferred(), b: deferred() };
    const calls = { request: [], announce: [] };
    const world = { sessions: new Map([['a', rows.a], ['b', rows.b]]) };
    const controller = createSessionPinController({
      getState: () => world,
      getPinned: (s) => s.meta.lifecyclePinned === true,
      request: (id, pinned) => { calls.request.push(id + ':' + pinned); return gates[id].promise; },
      render: () => {},
      requestList: () => {},
      captureFocus: () => null,
      restoreFocus: () => {},
      announce: (message) => calls.announce.push(message),
      reportError: () => {},
    });
    const pendingA = controller.toggle('a');
    const pendingB = controller.toggle('b');
    assert.strictEqual(controller.isPending('a'), true);
    assert.strictEqual(controller.isPending('b'), true);
    assert.deepStrictEqual(calls.request, ['a:true', 'b:true']);
    assert.strictEqual(await controller.toggle('b'), false);
    assert.strictEqual(calls.request.length, 2);
    gates.b.resolve(ack('b', true));
    assert.strictEqual(await pendingB, true);
    assert.strictEqual(controller.isPending('a'), true);
    assert.strictEqual(controller.isPending('b'), false);
    assert.strictEqual(rows.b.meta.lifecyclePinned, true);
    assert.strictEqual(rows.a.meta.lifecyclePinned, undefined);
    gates.a.resolve(ack('a', true));
    assert.strictEqual(await pendingA, true);
    assert.strictEqual(rows.a.meta.lifecyclePinned, true);
    assert.deepStrictEqual(calls.announce, ['Pinned B to top', 'Pinned A to top']);
  });
})();

const pinOrderModel = require('../public/js/session-pin-order');

// Phone pins deliberately have a separate controller: phone state is an array of
// cards (not the desktop Map/meta shape), and every completion is fenced by the
// private-state lease.
const { createSessionPins } = require('../public/m/session-pins');

function phonePinDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function phonePinHarness(options = {}) {
  let lease = options.lease || { principal: 'one' };
  const state = { sessions: options.sessions || [{ id: 'a', lifecycle_pinned: false }] };
  const calls = { api: [], render: 0, refresh: 0, errors: [] };
  const controller = createSessionPins({
    getState: () => state,
    captureLease: () => lease,
    isCurrent: (candidate) => candidate === lease,
    api: (path, request) => { calls.api.push({ path, request }); return options.api ? options.api(path, request) : Promise.resolve({ ok: true, sessionId: 'a', pinned: true }); },
    render: () => { calls.render += 1; if (options.renderThrows && calls.render === 1) throw new Error('render failed'); },
    refresh: () => { calls.refresh += 1; return Promise.resolve(); },
    reportError: (message) => calls.errors.push(message),
    captureFocus: () => { if (options.captureFocusThrows) throw new Error('focus failed'); return { id: 'a' }; },
    restoreFocus: () => {},
  });
  return { controller, state, calls, replaceLease: (next) => { lease = next; } };
}

test('phone session pins accept exact acknowledgments, preserve remote IDs, and write both field casings', async () => {
  const h = phonePinHarness({
    sessions: [{ id: 'remote:box/a', lifecycle_pinned: false }],
    api: () => Promise.resolve({ ok: true, sessionId: 'remote:box/a', pinned: true }),
  });
  const result = await h.controller.toggle('remote:box/a');
  assert.strictEqual(result, true);
  assert.deepStrictEqual(h.calls.api, [{
    path: '/api/sessions/remote%3Abox%2Fa/pin',
    request: { method: 'POST', body: { pinned: true } },
  }]);
  const card = h.state.sessions[0];
  assert.strictEqual(card.lifecyclePinned, true);
  assert.strictEqual(card.lifecycle_pinned, true);
  assert.strictEqual(h.calls.refresh, 1);
});

test('phone session pins reject malformed acknowledgments, workers, duplicate requests, and stale leases', async () => {
  for (const reply of [{ ok: true, sessionId: 'other', pinned: true }, { ok: true, sessionId: 'a', pinned: false }, { ok: false, sessionId: 'a', pinned: true }, null]) {
    const h = phonePinHarness({ api: () => Promise.resolve(reply) });
    assert.strictEqual(await h.controller.toggle('a'), false);
    assert.strictEqual(h.state.sessions[0].lifecycle_pinned, false);
    assert.strictEqual(h.calls.refresh, 0);
  }
  const worker = phonePinHarness({ sessions: [{ id: 'w', agent_role: 'worker', lifecyclePinned: false }] });
  assert.strictEqual(await worker.controller.toggle('w'), false);
  assert.strictEqual(worker.calls.api.length, 0);

  const gate = phonePinDeferred();
  const h = phonePinHarness({ api: () => gate.promise });
  const first = h.controller.toggle('a');
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 1);
  h.replaceLease({ principal: 'two' });
  gate.resolve({ ok: true, sessionId: 'a', pinned: true });
  assert.strictEqual(await first, false);
  assert.strictEqual(h.state.sessions[0].lifecyclePinned, undefined);
  assert.strictEqual(h.calls.refresh, 0);
  assert.deepStrictEqual(h.calls.errors, []);
});

test('phone session pins commit to a same-lease replacement card after an in-flight refresh', async () => {
  const gate = phonePinDeferred();
  const h = phonePinHarness({ api: () => gate.promise });
  const request = h.controller.toggle('a');
  const replacement = { id: 'a', lifecyclePinned: false };
  h.state.sessions.splice(0, 1, replacement);
  gate.resolve({ ok: true, sessionId: 'a', pinned: true });
  assert.strictEqual(await request, true);
  assert.strictEqual(replacement.lifecyclePinned, true);
  assert.strictEqual(replacement.lifecycle_pinned, true);
});

test('phone session pins leave state intact for network failures and rejected stale responses', async () => {
  const network = phonePinHarness({ api: () => Promise.reject(new Error('offline')) });
  assert.strictEqual(await network.controller.toggle('a'), false);
  assert.strictEqual(network.state.sessions[0].lifecycle_pinned, false);
  assert.strictEqual(network.calls.refresh, 0);
  assert.strictEqual(network.calls.errors.length, 1);

  const gate = phonePinDeferred();
  const stale = phonePinHarness({ api: () => gate.promise });
  const pending = stale.controller.toggle('a');
  stale.replaceLease({ principal: 'two' });
  gate.resolve(Promise.reject(new Error('old principal network failure')));
  assert.strictEqual(await pending, false);
  assert.deepStrictEqual(stale.calls.errors, []);
  assert.strictEqual(stale.calls.refresh, 0);
});

test('phone session pins allow a new lease request for the same id and old cleanup cannot clear it', async () => {
  const first = phonePinDeferred();
  const second = phonePinDeferred();
  let calls = 0;
  const h = phonePinHarness({ api: () => (++calls === 1 ? first.promise : second.promise) });
  const oldRequest = h.controller.toggle('a');
  h.replaceLease({ principal: 'two' });
  const newRequest = h.controller.toggle('a');
  assert.strictEqual(h.controller.isPending('a'), true);
  first.resolve({ ok: true, sessionId: 'a', pinned: true });
  assert.strictEqual(await oldRequest, false);
  assert.strictEqual(h.controller.isPending('a'), true);
  second.resolve({ ok: true, sessionId: 'a', pinned: true });
  assert.strictEqual(await newRequest, true);
  assert.strictEqual(h.controller.isPending('a'), false);
  assert.strictEqual(calls, 2);
});

test('phone session pins explicitly unpin and update the active card aliases', async () => {
  const active = { id: 'a', lifecyclePinned: true, lifecycle_pinned: true };
  const h = phonePinHarness({ sessions: [active] });
  h.state.activeSession = active;
  h.calls.api.length = 0;
  // The default harness ACK is pin=true, so supply the exact unpin confirmation.
  const unpin = createSessionPins({
    getState: () => h.state, captureLease: () => ({}) , isCurrent: () => true,
    api: () => Promise.resolve({ ok: true, sessionId: 'a', pinned: false }), render: () => {}, refresh: () => Promise.resolve(), reportError: () => {}, captureFocus: () => null, restoreFocus: () => {},
  });
  assert.strictEqual(await unpin.toggle('a'), true);
  assert.strictEqual(active.lifecyclePinned, false);
  assert.strictEqual(active.lifecycle_pinned, false);
});

test('phone session pins partitions roots above regular cards while retaining worker children only once', () => {
  const h = phonePinHarness();
  const cards = [
    { id: 'lead', lifecyclePinned: true },
    { id: 'worker', agentRole: 'worker', parentAgentSessionId: 'lead' },
    { id: 'plain' },
    { id: 'standalone-worker', agent_role: 'worker', lifecycle_pinned: true },
  ];
  const partitioned = h.controller.partition(cards);
  assert.deepStrictEqual(partitioned.pinned.map((card) => card.id), ['lead', 'worker']);
  assert.deepStrictEqual(partitioned.regular.map((card) => card.id), ['plain', 'standalone-worker']);
});

test('phone session pins give camel-case lifecycle state nullish precedence over snake-case state', () => {
  const h = phonePinHarness();
  assert.strictEqual(h.controller.isPinned({ lifecyclePinned: false, lifecycle_pinned: true }), false);
  assert.strictEqual(h.controller.isPinned({ lifecycle_pinned: true }), true);
});

test('phone session pins clear pending and resolve false when setup callbacks throw before a request', async () => {
  for (const options of [{ captureFocusThrows: true }, { renderThrows: true }]) {
    const h = phonePinHarness(options);
    assert.strictEqual(await h.controller.toggle('a'), false);
    assert.strictEqual(h.controller.isPending('a'), false);
    assert.strictEqual(h.calls.api.length, 0);
    assert.strictEqual(h.calls.errors.length, 1);
  }
});

// --- phone pin authorization through the shared private mutation runner ---
// The pin mutation is admin on the server (lib/auth-rules.js), so the phone must reuse the ONE private
// mutation runner (public/m/private-queue-actions.js) rather than a second protocol. These cases drive
// the REAL createPrivateQueueActions with injected dependencies (no fake runMutation): lease fencing and
// the scope refusal are the module's own code, only its I/O is a stub. With the passkey step-up ceremony
// removed, a mutation is exactly ONE send.
const { createPrivateQueueActions } = require('../public/m/private-queue-actions');

// One macrotask turn drains every microtask the runner chains, so an assertion placed after it sees a
// settled request without a sleep and without a clock (the whole path is promise-driven).
const pinFlushed = () => new Promise((resolve) => { setImmediate(resolve); });

// The production api failure shape (public/m/private-api.js:305-314): `status` + the parsed `payload`,
// with NO `err.code` — the server names the refusal in the body, so the payload is the only source.
const pinAuthRefusalError = () => Object.assign(new Error('Request failed'), {
  status: 403, payload: { error: 'step_up_required' },
});

function phonePinRunnerHarness(options = {}) {
  const world = {
    lease: options.lease || { principal: 'one' },
    state: { sessions: options.sessions || [{ id: 'a', lifecycle_pinned: false }] },
    scopes: options.scopes || ['read', 'respond', 'admin'],
  };
  const calls = { api: [], render: 0, refresh: 0, errors: [] };
  const api = (path, request) => {
    calls.api.push({ path, request });
    const script = typeof options.api === 'function' ? options.api(path, request, calls.api.length) : undefined;
    return script === undefined ? Promise.resolve({ ok: true, sessionId: 'a', pinned: true }) : script;
  };
  const queueActions = createPrivateQueueActions({
    getState: () => world.state,
    captureLease: () => world.lease,
    isLeaseCurrent: (candidate) => candidate === world.lease,
    privateScopeChangedError: () => Object.assign(new Error('Private phone data is paused.'), { code: 'private_scope_changed' }),
    responseErrorCode: (payload, fallback = '') => String(payload?.error || payload?.code || fallback || ''),
    responseErrorMessage: (payload, fallback = '') => String(payload?.message || payload?.error || fallback || ''),
    setConnection: () => {},
    api,
  });
  const controller = createSessionPins({
    getState: () => world.state,
    captureLease: () => world.lease,
    isCurrent: (candidate) => candidate === world.lease,
    api,
    responseErrorCode: (payload, fallback = '') => payload?.error || payload?.code || fallback,
    render: () => { calls.render += 1; },
    refresh: () => { calls.refresh += 1; return Promise.resolve(); },
    reportError: (message) => calls.errors.push(message),
    captureFocus: () => ({ id: 'a' }),
    restoreFocus: () => {},
    canPin: () => world.scopes.includes('admin'),
    runAuthorizedAction: (...args) => queueActions.runMutation(...args),
  });
  return { controller, world, calls, api, replaceLease: (next) => { world.lease = next; } };
}

test('phone pin authorization: one tap posts exactly one request, opens no ceremony and writes both field casings', async () => {
  const h = phonePinRunnerHarness({ api: () => Promise.resolve({ ok: true, sessionId: 'a', pinned: true }) });
  assert.strictEqual(await h.controller.toggle('a'), true);
  assert.deepStrictEqual(h.calls.api, [{ path: '/api/sessions/a/pin', request: { method: 'POST', body: { pinned: true } } }]);
  assert.strictEqual(h.calls.api.length, 1);
  assert.strictEqual(h.calls.refresh, 1);
  assert.strictEqual(h.world.state.sessions[0].lifecyclePinned, true);
  assert.strictEqual(h.world.state.sessions[0].lifecycle_pinned, true);
  assert.strictEqual(h.controller.isPending('a'), false);
  assert.deepStrictEqual(h.calls.errors, []);
});

test('phone pin authorization: an unpin posts pinned=false once', async () => {
  const h = phonePinRunnerHarness({
    sessions: [{ id: 'a', lifecycle_pinned: true }],
    api: () => Promise.resolve({ ok: true, sessionId: 'a', pinned: false }),
  });
  assert.strictEqual(await h.controller.toggle('a'), true);
  assert.deepStrictEqual(h.calls.api, [{ path: '/api/sessions/a/pin', request: { method: 'POST', body: { pinned: false } } }]);
  assert.strictEqual(h.calls.api.length, 1);
  assert.strictEqual(h.world.state.sessions[0].lifecycle_pinned, false);
});

// (post-step-up-removal): a refusal is NOT retried. One tap is one request, whatever the server
// answers — a 403 must never open a second send or a ceremony.
test('phone pin authorization: a 403 auth refusal is reported once with no retry and no second request', async () => {
  const h = phonePinRunnerHarness({ api: () => Promise.reject(pinAuthRefusalError()) });
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 1);
  assert.strictEqual(h.calls.refresh, 0);
  assert.deepStrictEqual(h.calls.errors, ['Could not pin this session. Try again.']);
  assert.strictEqual(h.controller.isPending('a'), false);
  assert.strictEqual(h.world.state.sessions[0].lifecycle_pinned, false);
});

test('phone pin authorization: a lease replaced while the request is in flight cannot post or repaint the old intent', async () => {
  const gate = pinOrderDeferred();
  const h = phonePinRunnerHarness({ api: () => gate.promise });
  const request = h.controller.toggle('a');
  await pinFlushed();
  const renderBefore = h.calls.render;
  h.replaceLease({ principal: 'two' });
  gate.resolve({ ok: true, sessionId: 'a', pinned: true });
  assert.strictEqual(await request, false);
  assert.strictEqual(h.calls.api.length, 1);
  assert.strictEqual(h.world.state.sessions[0].lifecycle_pinned, false);
  assert.strictEqual(h.world.state.sessions[0].lifecyclePinned, undefined);
  assert.strictEqual(h.calls.refresh, 0);
  assert.strictEqual(h.calls.render, renderBefore);
  assert.deepStrictEqual(h.calls.errors, []);
});

test('phone pin authorization: a duplicate pending tap sends one request', async () => {
  const gate = pinOrderDeferred();
  const h = phonePinRunnerHarness({ api: () => gate.promise });
  const first = h.controller.toggle('a');
  await pinFlushed();
  assert.strictEqual(h.controller.isPending('a'), true);
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 1);
  gate.resolve({ ok: true, sessionId: 'a', pinned: true });
  assert.strictEqual(await first, true);
  assert.strictEqual(h.calls.api.length, 1);
});

test('phone pin authorization: a token without admin scope refuses honestly with no request', async () => {
  const h = phonePinRunnerHarness({ scopes: ['read', 'respond'] });
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 0);
  assert.strictEqual(h.calls.errors.length, 1);
  assert.match(h.calls.errors[0], /Admin access/);
  assert.strictEqual(h.controller.isPending('a'), false);
  assert.strictEqual(h.calls.refresh, 0);
});

// The production api failure shape (public/m/private-api.js:305-314) is `status` + `payload`, with NO
// `err.code`: the payload is the only thing that names the refusal, so the code must come from the app's
// responseErrorCode(payload, fallback) reader, never from a fabricated err.code.
test('phone pin authorization: a server insufficient_scope payload reports admin once and never re-confirms', async () => {
  const h = phonePinRunnerHarness({
    api: () => Promise.reject(Object.assign(new Error('Request failed'), {
      status: 403, payload: { code: 'insufficient_scope' },
    })),
  });
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 1);
  assert.strictEqual(h.calls.errors.length, 1);
  assert.match(h.calls.errors[0], /Admin access/);
  assert.strictEqual(h.calls.refresh, 0);
});

test('phone pin authorization: a server payload.error insufficient_scope reports admin once and never re-confirms', async () => {
  const h = phonePinRunnerHarness({
    api: () => Promise.reject(Object.assign(new Error('Forbidden'), {
      status: 403, payload: { error: 'insufficient_scope' },
    })),
  });
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 1);
  assert.strictEqual(h.calls.errors.length, 1);
  assert.match(h.calls.errors[0], /Admin access/);
  assert.strictEqual(h.calls.refresh, 0);
});

test('phone pin authorization: a 403 without a scope code keeps the ordinary retry message', async () => {
  const h = phonePinRunnerHarness({
    api: () => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403, payload: { error: 'forbidden' } })),
  });
  assert.strictEqual(await h.controller.toggle('a'), false);
  assert.strictEqual(h.calls.api.length, 1);
  assert.deepStrictEqual(h.calls.errors, ['Could not pin this session. Try again.']);
});

function pinOrderDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makePinOrderController(options) {
  const reports = [];
  const controller = pinOrderModel.createActivePinOrderController({
    getState: () => options.state(),
    getRoots: () => options.roots().slice(),
    save: options.save,
    render: options.render || (() => {}),
    announce: options.announce || (() => {}),
    reportError: (message) => reports.push(message)
  });
  return { controller, reports };
}

test('pin order normalizes hostile ids, drops invalid ones, never mutates input', () => {
  const input = Object.freeze(['__proto__', 'b', '', 'b', 7, null, 'constructor', 'toString']);
  assert.deepStrictEqual(pinOrderModel.normalizeActivePinOrder(input), ['__proto__', 'b', 'constructor', 'toString']);
  assert.strictEqual(input.length, 8);
  assert.deepStrictEqual(pinOrderModel.normalizeActivePinOrder(Object.freeze([undefined, {}, 'x', 'x'])), ['x']);
  for (const bad of ['a', null, 7, {}, []]) assert.deepStrictEqual(pinOrderModel.normalizeActivePinOrder(bad), []);
});

test('pin order moves before/after, keeps hidden and unknown ids, rejects no-ops', () => {
  const roots = Object.freeze(['a', 'b', 'c']);
  assert.deepStrictEqual(pinOrderModel.moveActivePinOrder([], roots, 'c', 'a'), ['c', 'a', 'b']);
  assert.deepStrictEqual(pinOrderModel.moveActivePinOrder([], roots, 'a', 'c', 'after'), ['b', 'c', 'a']);
  assert.deepStrictEqual(pinOrderModel.moveActivePinOrder(Object.freeze(['unknown', 'a', 'b']), roots, 'c', 'b'), ['unknown', 'a', 'c', 'b']);
  assert.deepStrictEqual(pinOrderModel.moveActivePinOrder(null, roots, 'a', 'c', 'after'), ['b', 'c', 'a']);
  assert.strictEqual(pinOrderModel.moveActivePinOrder([], roots, 'a', 'a'), null);
  assert.strictEqual(pinOrderModel.moveActivePinOrder([], roots, 'a', 'b'), null);
  assert.strictEqual(pinOrderModel.moveActivePinOrder([], roots, 'a', 'd'), null);
  assert.strictEqual(pinOrderModel.moveActivePinOrder([], roots, 'a', 'c', 'sideways'), null);
  assert.strictEqual(pinOrderModel.moveActivePinOrder([], roots, 'a', 7), null);
});

test('pin order compare ranks [id, session] entries, else falls back with the entries', () => {
  const { controller } = makePinOrderController({ state: () => ({}), roots: () => [], save: async () => ({ ok: true }) });
  controller.hydrate(['b', 'a']);
  const bySession = (x, y) => (x[1].at < y[1].at ? -1 : 1);
  assert.ok(controller.compare(['b', {}], ['a', {}], bySession) < 0);
  assert.ok(controller.compare(['a', {}], ['b', {}], bySession) > 0);
  assert.strictEqual(controller.compare(['b', {}], ['b', {}], bySession), 0);
  assert.strictEqual(controller.compare(['x', { at: 1 }], ['y', { at: 2 }], bySession), -1);
  assert.strictEqual(controller.compare(['x', { at: 1 }], ['y', { at: 2 }]), 0);
});

test('pin order controller gates on hydrate and single-flights a confirmed move', async () => {
  const gate = pinOrderDeferred(), calls = [];
  const roots = ['a', 'b', 'c'], state = {};
  const { controller, reports } = makePinOrderController({
    state: () => state, roots: () => roots, save: (order) => { calls.push(order); return gate.promise; }
  });
  assert.strictEqual(controller.ready(), false);
  assert.strictEqual(await controller.move('c', 'a'), false);
  controller.hydrate([]);
  assert.strictEqual(controller.ready(), true);
  assert.deepStrictEqual(controller.order(), []);
  const inFlight = controller.move('c', 'a');
  assert.strictEqual(controller.pending(), true);
  assert.strictEqual(await controller.move('a', 'b'), false);
  assert.deepStrictEqual(controller.order(), []);
  gate.resolve({ ok: true });
  assert.strictEqual(await inFlight, true);
  assert.strictEqual(controller.pending(), false); assert.deepStrictEqual(controller.order(), ['c', 'a', 'b']);
  assert.deepStrictEqual(calls, [['c', 'a', 'b']]);
  assert.deepStrictEqual(reports, []);
});

test('pin order controller keeps committed order when the save is unconfirmed', async () => {
  const roots = ['a', 'b', 'c'];
  const savers = [async () => ({ ok: false }), async () => null, async () => { throw new Error('save failed'); }];
  const world = {};
  for (const save of savers) {
    const { controller, reports } = makePinOrderController({ state: () => world, roots: () => roots, save });
    controller.hydrate(['a', 'b', 'c']);
    assert.strictEqual(await controller.move('c', 'a'), false);
    assert.deepStrictEqual(controller.order(), ['a', 'b', 'c']); assert.strictEqual(controller.pending(), false);
    assert.deepStrictEqual(reports, ['Could not save pinned session order. Try again.']);
  }
});

test('pin order controller ignores acks for stale state, revision or removed roots', async () => {
  const scenarios = [
    { name: 'fresh', mutate: () => {}, ok: true, order: ['c', 'a', 'b'] },
    { name: 'unrelated pin', mutate: (c) => { c.live.push('d'); }, ok: true, order: ['c', 'a', 'b'] },
    { name: 'new state', mutate: (c) => { c.world.state = {}; }, ok: false, order: [] },
    { name: 'rehydrate', mutate: (c) => { c.controller.hydrate(['b']); }, ok: false, order: ['b'] },
    { name: 'removed source', mutate: (c) => { c.live.length = 0; c.live.push('a', 'b'); }, ok: false, order: [] }
  ];
  for (const scenario of scenarios) {
    const gate = pinOrderDeferred(), world = { state: {} };
    const live = ['a', 'b', 'c'];
    const { controller, reports } = makePinOrderController({ state: () => world.state, roots: () => live, save: () => gate.promise });
    controller.hydrate([]);
    const inFlight = controller.move('c', 'a');
    scenario.mutate({ world, live, controller });
    gate.resolve({ ok: true });
    assert.strictEqual(await inFlight, scenario.ok, scenario.name);
    assert.deepStrictEqual(controller.order(), scenario.order, scenario.name);
    assert.deepStrictEqual(reports, [], scenario.name);
  }
});

// --- The selected program row keeps its lanes chip visible -----------------------------------
// Selected-row lanes chip: a `.session-item.active` row's
// own background IS var(--accent) (app.css:1647) and a chip's `color` always beats the row's inherited
// foreground, so a row chip that colours its text var(--accent) is drawn accent-on-accent (1:1) when
// selected: present in the DOM, invisible to the eye. Every accent-coloured row chip therefore needs its
// own `.session-item.active` override (as .session-lifecycle-chip, app.css:1761, already has) — this is
// the gate that fails on the next accent chip shipped without one.
test('selected-row: every accent-coloured row chip has a .session-item.active override (lanes chip canary)', () => {
  const CSS_DIR = path.join(ROOT, 'public', 'css');
  const rules = [];
  for (const name of fs.readdirSync(CSS_DIR).filter((f) => f.endsWith('.css')).sort()) {
    const source = fs.readFileSync(path.join(CSS_DIR, name), 'utf8');
    // Innermost selector/declaration pairs only; an @media/@supports wrapper's own block carries no
    // class-name selector, so a wrapper match names no class and is ignored by the filters below.
    for (const match of source.matchAll(/([^{}]+)\{([^}]*)\}/g)) rules.push({ file: name, selector: match[1], decl: match[2] });
  }
  assert.ok(rules.length > 1000, `expected to extract the stylesheet's rules, got ${rules.length}`);

  // The candidate classes: the literal class="..." of a row, plus the lanes chip's own output. The row
  // template lives in the frozen public/index.html, so slice its function the same way other tests do.
  const rowStart = INDEX_SOURCE.indexOf('function _activeSessionRowHtml(');
  assert.ok(rowStart > -1, 'expected _activeSessionRowHtml in public/index.html');
  const rowSource = INDEX_SOURCE.slice(rowStart, INDEX_SOURCE.indexOf('\nfunction ', rowStart + 1));
  assert.ok(rowSource.length > 500, 'expected the sliced row template to be a whole function');
  const tree = require('../public/js/core/active-session-tree.js');
  const chipHtml = tree.programLanesChipHtml({ programId: 'p', counts: { lanes: 2, running: 1, waiting: 1 } }, false, {});
  const classes = new Set();
  for (const source of [rowSource, chipHtml]) {
    for (const attr of source.matchAll(/class="([^"]*)"/g)) {
      for (const token of attr[1].matchAll(/[A-Za-z][\w-]*/g)) classes.add(token[0]);
    }
  }

  const namesClass = (selector, cls) => new RegExp(`\\.${cls.replace(/-/g, '\\-')}(?![\\w-])`).test(selector);
  const setsAccentText = (decl) => /(^|[;\s])color:\s*var\(--accent\)/.test(decl);
  // "Accent-coloured" = a rule that names the class, is not itself a selected-row rule, and paints its
  // text var(--accent). Borders, outlines and fills in --accent are fine: they cannot vanish on accent.
  const accentClasses = [...classes]
    .filter((cls) => rules.some((rule) => namesClass(rule.selector, cls) && !rule.selector.includes('.active') && setsAccentText(rule.decl)))
    .sort();
  // Canary: guards against the extraction silently finding nothing (a renamed chip would otherwise make
  // this test pass vacuously rather than fail).
  assert.ok(accentClasses.includes('program-lanes-chip'),
    `the extraction must find the lanes chip's accent base rule; accent-coloured classes found: ${accentClasses.join(', ') || '(none)'}`);

  for (const cls of accentClasses) {
    const override = rules.find((rule) => rule.selector.includes('.session-item.active') && namesClass(rule.selector, cls)
      && /(^|[;\s])color:/.test(rule.decl) && !setsAccentText(rule.decl));
    assert.ok(override,
      `.${cls} paints its text var(--accent) but has no .session-item.active override, so it is invisible on the selected row (app.css:1647 makes the row background var(--accent))`);
  }
});

// --- A Recent-only group keeps its `group_expanded` state through an Active toggle -------------
// `group_expanded` is ONE map
// with TWO writers: the Active list's `.group-chip` (`toggleGroupExpanded`) and the Recent list's
// `<details class="recent-group">` (public/js/core/program-group-render.js). A group appears in
// Active iff a member is live and in Recent iff a member is closed -- so a group whose members are all
// closed exists ONLY in Recent. A keep-set built from the Active list alone (the DOM's visible chips +
// the live sessions' own stamps) therefore drops that group's stored entry on the next Active toggle,
// and the Recent group springs back open. The keep-set must union in every group id the current Recent
// list draws -- read off the same rows the Recent renderer reads (`allRecentSessions`, public/index.html).

const TREE_UI_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'active-session-tree-ui.js'), 'utf8');
// The program disclosure (the lanes chip) lives in its own module now, and public/index.html loads it
// immediately BEFORE active-session-tree-ui.js -- so the sandbox loads both, in that order, rather than a
// page that is only half wired.
const TREE_UI_PARTS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'active-session-tree-ui-parts.js'), 'utf8');
const jsonable = (value) => JSON.parse(JSON.stringify(value));

// The minimal DOM the module's own mask scans touch: `.group-chip[data-group-id]` (its OTHER selector,
// `.program-lanes-chip`, is the program half and stays empty here).
function makeChipDom() {
  const chips = [];
  return {
    chip(id) {
      const el = {
        className: 'group-chip', attrs: { 'data-group-id': id }, listeners: {},
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
        setAttribute(name, value) { this.attrs[name] = String(value); },
        addEventListener() {}, removeEventListener() {},
      };
      chips.push(el);
      return el;
    },
    document: {
      querySelectorAll: (selector) => (selector === '.group-chip' ? chips.slice() : []),
      addEventListener() {}, removeEventListener() {},
    },
  };
}

// Load the shipped disclosure module into one vm sandbox with the page globals it reads: `state`
// (public/index.html:3435), `allRecentSessions` (public/index.html:31407), `_lastServerSearchResults`
// (public/index.html:34502, the server-search half of the same list), `savePref`, `renderSessionList`.
function loadTreeUi(options) {
  const opts = options || {};
  const dom = makeChipDom();
  const prefs = [];
  const sandbox = {
    document: dom.document,
    console: console,
    state: Object.assign({ sessions: new Map(), token: 'tok', programExpanded: {}, groupExpanded: {} }, opts.state || {}),
    savePref: (key, value) => { prefs.push([key, value]); return { ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }; },
    renderSessionList: () => {},
    setTimeout: () => 0, clearTimeout: () => {},
    addEventListener: () => {}, removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  if (Object.prototype.hasOwnProperty.call(opts, 'allRecentSessions')) sandbox.allRecentSessions = opts.allRecentSessions;
  if (Object.prototype.hasOwnProperty.call(opts, 'lastServerSearchResults')) sandbox._lastServerSearchResults = opts.lastServerSearchResults;
  vm.createContext(sandbox);
  vm.runInContext(TREE_UI_PARTS_SOURCE, sandbox, { filename: 'active-session-tree-ui-parts.js' });
  vm.runInContext(TREE_UI_SOURCE, sandbox, { filename: 'active-session-tree-ui.js' });
  return { sandbox: sandbox, dom: dom, prefs: prefs };
}

test('an Active toggle keeps the stored state of a group that exists only in Recent', () => {
  const live = { id: 'a', meta: { label: 'a', bucket: 'idle', group: { id: 'g1', name: 'Live' } } };
  // One Recent row in each wire shape the reader accepts (`row.group`, then `row.meta.group`).
  const page = loadTreeUi({
    state: { sessions: new Map([['a', live]]), groupExpanded: { gR: false, gM: false } },
    allRecentSessions: [
      { sessionId: 'r1', group: { id: 'gR', name: 'Recent only' } },
      { sessionId: 'r2', meta: { group: { id: 'gM', name: 'Recent meta' } } },
      { sessionId: 'r3' },
    ],
  });
  page.dom.chip('g1'); // the Active list draws g1's chip

  page.sandbox._setGroupExpanded({ g1: false });

  assert.deepStrictEqual(jsonable(page.sandbox.state.groupExpanded), { gR: false, gM: false, g1: false },
    'both Recent-only groups keep their collapse (both stamp shapes) beside the Active toggle');
  assert.deepStrictEqual(jsonable(page.prefs), [['group_expanded', { gR: false, gM: false, g1: false }]],
    'and the pruned map is the one persisted');

  // ... and the same holds for a group that only exists in the DOM (a live, filter-visible chip).
  page.sandbox._setGroupExpanded({ gR: true });
  assert.deepStrictEqual(jsonable(page.sandbox.state.groupExpanded), { gR: true, gM: false, g1: false });
});

test('a group id in neither the Active list nor the Recent list is still pruned', () => {
  const page = loadTreeUi({
    state: { sessions: new Map([['a', { id: 'a', meta: { group: { id: 'g1' } } }]]), groupExpanded: { gGone: false } },
    allRecentSessions: [{ sessionId: 'r1', group: { id: 'gR' } }],
  });
  page.dom.chip('g1');

  page.sandbox._setGroupExpanded({ g1: true });

  assert.deepStrictEqual(jsonable(page.sandbox.state.groupExpanded), { g1: true },
    'gGone is neither live, visible, nor in Recent');
});

test('with no Recent rows loaded the prune is unchanged (the pre-fix rule)', () => {
  const page = loadTreeUi({
    state: { sessions: new Map([['a', { id: 'a', meta: { group: { id: 'g1' } } }]]), groupExpanded: { gR: false } },
  });
  page.dom.chip('g1');

  page.sandbox._setGroupExpanded({ g1: true });

  assert.deepStrictEqual(jsonable(page.sandbox.state.groupExpanded), { g1: true },
    'no Recent list, no extra ids kept');
});

// The Recent group's "Ungroup" control is a 10 px label on the summary's own
// `color-mix(in srgb, var(--bg-light) 92%, #000 8%)` background (app.css, .recent-group-summary), so it
// needs AA's 4.5:1 -- not the 3:1 large-text floor. --fg-dim lands at ~2.5:1 there; --fg-muted clears it.
// The ratio is computed here rather than taken on trust: a later token change that re-breaks the contrast
// fails this test, and reverting `color` to --fg-dim fails it too.
test('.recent-group-ungroup paints its label with a token that clears WCAG AA on its own background', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');
  const rule = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .find((m) => /(^|[,\s])\.recent-group-ungroup\b/.test(m[1]) && /(^|[;\s])color:/.test(m[2]));
  assert.ok(rule, 'expected a .recent-group-ungroup rule that paints a colour');
  const token = /(^|[;\s])color:\s*var\((--[\w-]+)\)/.exec(rule[2]);
  assert.ok(token, `the label must use a theme token, never a literal colour: ${rule[2].trim()}`);

  // The dark theme is the first `:root` block; the light theme re-declares the same names further down.
  const dark = /:root\s*\{([^}]*)\}/.exec(css);
  assert.ok(dark, 'expected the :root theme block');
  const value = (name) => {
    const hit = new RegExp(`\\${name}:\\s*#([0-9a-fA-F]{6})`).exec(dark[1]);
    assert.ok(hit, `expected ${name} as a hex value in :root`);
    return [0, 2, 4].map((at) => parseInt(hit[1].slice(at, at + 2), 16));
  };
  const channel = (c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : (((c / 255) + 0.055) / 1.055) ** 2.4);
  const luminance = (rgb) => 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
  // The summary's background: 92 % of --bg-light over 8 % black, one 8-bit channel at a time.
  const background = value('--bg-light').map((c) => Math.round(c * 0.92));
  const fg = value(token[2]);
  const ratio = (Math.max(luminance(fg), luminance(background)) + 0.05) / (Math.min(luminance(fg), luminance(background)) + 0.05);
  assert.ok(ratio >= 4.5,
    `${token[2]} on the .recent-group-summary background is ${ratio.toFixed(2)}:1; a 10 px label needs 4.5:1 (AA)`);
  const dim = value('--fg-dim');
  const dimRatio = (Math.max(luminance(dim), luminance(background)) + 0.05) / (Math.min(luminance(dim), luminance(background)) + 0.05);
  assert.ok(dimRatio < 4.5, `canary: --fg-dim must be the failing token this rule moved away from (${dimRatio.toFixed(2)}:1)`);
});

// The Recent list draws SERVER-SEARCH results too, and those come from the page's own
// `_lastServerSearchResults` (public/index.html:35024 → renderServerSearchResults), never from
// `allRecentSessions`. A group that matches the search term while its members sit outside the Recent
// window (older than the window, or on another machine) exists ONLY there, so the keep-set has to read it.
test('a collapsed group present ONLY in the server-search Recent results survives the prune', () => {
  const page = loadTreeUi({
    state: { sessions: new Map([['a', { id: 'a', meta: { group: { id: 'g1' } } }]]), groupExpanded: { gSearch: false, gMeta: false, gGone: false } },
    allRecentSessions: [],
    lastServerSearchResults: [
      { sessionId: 's1', group: { id: 'gSearch', name: 'Older, other machine' } },
      { sessionId: 's2', meta: { group: { id: 'gMeta' } } },
      { sessionId: 's3' },
    ],
  });
  page.dom.chip('g1'); // the Active list draws g1's chip

  page.sandbox._setGroupExpanded({ g1: true });

  assert.deepStrictEqual(jsonable(page.sandbox.state.groupExpanded), { gSearch: false, gMeta: false, g1: true },
    'both search-row stamp shapes keep their collapse beside the Active toggle (row.group, then row.meta.group)');
  assert.deepStrictEqual(jsonable(page.prefs), [['group_expanded', { gSearch: false, gMeta: false, g1: true }]],
    'and the pruned map is the one persisted');
});

test('a search-only group id that the search list no longer holds is still pruned', () => {
  const page = loadTreeUi({
    state: { sessions: new Map(), groupExpanded: { gStale: false } },
    lastServerSearchResults: [],
  });

  page.sandbox._setGroupExpanded({});

  assert.deepStrictEqual(jsonable(page.sandbox.state.groupExpanded), {},
    'an empty search list keeps nothing: the prune rule itself is unchanged');
});
