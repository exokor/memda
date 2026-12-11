// @test-inputs: ../public/m/ ../public/js/
'use strict';
// The phone Status list must never drop a worker whose lead is not in the SAME section, and must never
// promote that worker to a bare top-level row. A worker drawn in a section whose lead exists in the
// full box+search-filtered list but is not itself drawn in that section is drawn under a dimmed
// CONTEXT ROW of its lead (`data-lead-context="1"`), which the section never counts.
//
// The app.js functions are extracted by BRACE-MATCHING (the same harness phone-box-filter.test.js
// uses) and run in a `vm` realm whose SessionHomeBuckets / CTMBoxFilter / worker-tree are the REAL
// modules. Before this change the "Running" count section promoted the running worker to a top-level
// row and the default view's Running section drew nothing for it; both are pinned here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
const sessionHomeBuckets = require('../public/js/session-home-buckets');
const boxFilter = require('../public/m/box-filter');
const workerTree = require('../public/js/core/worker-tree'); // the real nesting/context module the phone uses

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Brace-matched extraction of one top-level `function <name>(...) { ... }` from app.js source. */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js declares function ${name}`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${name}`);
}

const APP_FNS = [
  'normalizeHomeSearchText', 'homeSearchTokens', 'homeSessionSearchText', 'homeSessionMatchesSearch',
  'cardBucket', 'buildHomeFilteredView', 'homeSectionId', 'section', 'homeLeadCards',
  'homeCountEmptyText', 'homeCountSectionsHtml', 'renderHomeCounts',
  'homeCardUnitHtml', 'homeWorkerRowsHtml', 'homeWorkerToggleHtml', 'homeWorkerGroupExpanded',
  'homeWorkerPlan', 'homeNativeRowHtml', 'leadlessWorkersSection',
];

/**
 * Compile the extracted app.js functions into one vm realm. `init.state` seeds the shared state object;
 * SessionHomeBuckets / CTMBoxFilter / worker-tree are the REAL modules, and `sessionRow` is reduced to
 * the bytes these cases read (id + role, exactly like the phone's own row renderer's contract).
 */
function loadAppFns(init = {}) {
  const src = APP_FNS.map((name) => extractFn(APP_SOURCE, name)).join('\n');
  const state = Object.assign({
    activeTab: 'status', homeSearchQuery: '', homeCountFilter: '', sessions: [], machines: [], standupMachines: [],
    docViewer: { open: false },
  }, init.state);
  const globalScope = { CTMBoxFilter: boxFilter, SessionHomeBuckets: sessionHomeBuckets };
  const sandbox = {
    console,
    esc,
    Date: { now: () => NOW },
    state,
    window: null,
    globalThis: globalScope,
    SessionHomeBuckets: sessionHomeBuckets,
    ...workerTree,
    sessionRow: (card) => `<div class="session-row" data-open-session="${card.id}"></div>`,
    modelDisplayLabel: (value) => String(value == null ? '' : value),
    visibleStatusSessions: (sessions) => sessions,
    openPrimaryTab: () => {},
    isDetailOpen: () => false,
    renderStatus: () => {},
    $: () => null,
  };
  sandbox.window = sandbox;
  const params = Object.keys(sandbox);
  const fn = vm.compileFunction(`${src}\nreturn { ${APP_FNS.join(', ')} };`, params, { filename: 'app-fns.js' });
  return { api: fn(...params.map((p) => sandbox[p])), state };
}

const RUNNING = (id, extra = {}) => ({ id, title: id, status: 'running', lastActivity: NOW - 1000, agentRole: 'worker', ...extra });
const recentCard = (id, extra = {}) => ({ id, title: id, status: 'idle', lastActivity: NOW - 1000, ...extra });
const inactiveCard = (id) => ({ id, title: id, status: 'idle', lastActivity: NOW - 100 * HOUR });

/** The incident fixture: TL leads idle/recent, each running worker pointing at its lead by parent id. */
function census() {
  const prog = (role) => ({ id: 'prg_000000', label: 'example program', role });
  return [
    recentCard('aaa1b2c3', { program: prog('em') }),          // EM of the program
    recentCard('aaa2b3c4', { program: prog('tl') }),          // TL, same program
    recentCard('bbb1c2d3'),                                    // TL A
    RUNNING('bbb2c3d4', { parentAgentSessionId: 'bbb1c2d3' }),// worker under TL A
    recentCard('ccc1d2e3'),                                    // TL B
    RUNNING('ccc2d3e4', { parentAgentSessionId: 'ccc1d2e3' }),// worker under TL B
    recentCard('ddd1e2f3'),                                    // TL C
    RUNNING('ddd2e3f4', { parentAgentSessionId: 'ddd1e2f3' }),// worker under TL C
  ];
}

/** The exact context-lead unit bytes: lead row wrapped with data-lead-context, worker rows indented. */
const ctxUnit = (lead, worker) => `<div class="home-lead-context" data-lead-context="1">`
  + `<div class="session-row" data-open-session="${lead}"></div>`
  + `<div class="home-worker-rows"><div class="session-row" data-open-session="${worker}"></div></div></div>`;

// ── Count filter 'running' draws each running worker under a context lead ─────────────────

test('Running pressed draws one context-lead unit per worker, never a bare worker row', () => {
  const { api } = loadAppFns({ state: { sessions: census(), homeCountFilter: 'running' } });
  const view = api.buildHomeFilteredView();
  assert.deepEqual(view.sessions.map((c) => c.id).sort(), ['bbb2c3d4', 'ccc2d3e4', 'ddd2e3f4'], 'only the running workers are counted');
  view.workerPlan = api.homeWorkerPlan(view.sessions, view.fullSessions);
  view.pinnedRootIds = new Set();
  const html = api.homeCountSectionsHtml(view);

  // exactly three context rows (the three leads), each followed by its own running worker
  assert.equal((html.match(/data-lead-context="1"/g) || []).length, 3, 'one context row per running worker');
  assert.ok(html.includes(ctxUnit('bbb1c2d3', 'bbb2c3d4')), 'the first TL is a context row over its worker');
  assert.ok(html.includes(ctxUnit('ccc1d2e3', 'ccc2d3e4')), 'the second TL is a context row over its worker');
  assert.ok(html.includes(ctxUnit('ddd1e2f3', 'ddd2e3f4')), 'the third TL is a context row over its worker');
  // and no worker is a bare top-level row: each worker row lives inside a .home-worker-rows block
  assert.equal((html.match(/class="session-row"/g) || []).length, 6, 'three leads + three workers, nothing else');
  assert.equal((html.match(/class="home-worker-rows"/g) || []).length, 3, 'every worker row is nested');
  // the count tile still reads the number of RUNNING cards, not the rows
  assert.match(api.renderHomeCounts(view), /<strong>3<\/strong> Running/, 'the Running tile still says 3');
  assert.doesNotMatch(html, /empty-state/, 'no "Nothing running." while three workers are running');
});

// ── The default view shows the workers under context leads, leads stay in Recent ───────────

test('the default Running section draws the workers under context leads, not "Nothing running"', () => {
  const { api } = loadAppFns({ state: { sessions: census() } });
  const view = api.buildHomeFilteredView();
  view.workerPlan = api.homeWorkerPlan(view.sessions, view.fullSessions);
  view.pinnedRootIds = new Set();

  const runningUnits = api.homeLeadCards(view, 'running');
  assert.equal(runningUnits.filter((u) => u && u.contextLead).length, 3, 'one context-lead unit per running worker');
  const runningHtml = api.section('running', runningUnits.map((u) => api.homeCardUnitHtml(u, view)));
  assert.match(runningHtml, /data-lead-context="1"/, 'the Running section draws a context lead');
  assert.match(runningHtml, /data-open-session="bbb2c3d4"/, 'and the running worker under it');
  assert.doesNotMatch(runningHtml, /Nothing running/, 'the Running section is not empty');
  assert.match(runningHtml, /<div class="section-title"><span>Running<\/span><span>3<\/span><\/div>/, 'the header counts the running cards');

  // Recent still draws each lead, with its workers toggle under it
  const recentUnits = api.homeLeadCards(view, 'recent');
  const lead = recentUnits.find((u) => u && u.id === 'bbb1c2d3');
  assert.ok(lead, 'the lead is still a top-level Recent row');
  const leadHtml = api.homeCardUnitHtml(lead, view);
  assert.match(leadHtml, /data-open-session="bbb1c2d3"/, 'the lead row itself');
  assert.match(leadHtml, /data-home-worker-toggle="bbb1c2d3"/, 'the lead keeps its workers toggle');
  assert.match(leadHtml, /data-open-session="bbb2c3d4"/, 'and the worker nests under the lead here too');
});

// ── A worker whose lead is nowhere still goes to "Workers without a lead" ─────────────────

test('a worker whose lead is absent from the whole list is leadless, never a top-level row', () => {
  const orphan = RUNNING('orphan-1', { parentAgentSessionId: 'gone' });
  const { api } = loadAppFns({ state: { sessions: [orphan, recentCard('lead-x')] } });
  const view = api.buildHomeFilteredView();
  view.workerPlan = api.homeWorkerPlan(view.sessions, view.fullSessions);
  view.pinnedRootIds = new Set();

  assert.ok(!api.homeLeadCards(view, 'running').some((u) => u && u.id === 'orphan-1'),
    'a worker with no lead is never promoted to a bare section row');
  const leadless = api.leadlessWorkersSection(view);
  assert.match(leadless, /Workers without a lead/, 'it lands in the ONE leadless group');
  assert.match(leadless, /data-open-session="orphan-1"/, 'the orphan worker row is drawn there');

  // the count filter keeps it as its own card, so the tile and the flat list still agree
  const orphanView = loadAppFns({ state: { sessions: [orphan, recentCard('lead-x')], homeCountFilter: 'running' } });
  const ov = orphanView.api.buildHomeFilteredView();
  ov.pinnedRootIds = new Set();
  const flat = orphanView.api.homeCountSectionsHtml(ov);
  assert.equal((flat.match(/class="session-row"/g) || []).length, 1, 'the flat count section draws the orphan once');
  assert.match(orphanView.api.renderHomeCounts(ov), /<strong>1<\/strong> Running/, 'and the tile counts it too');
});

// ── unlisted shapes ──────────────────────────────────────────────────────────────────────────────

test('shape: a worker whose lead IS in the same section nests under it, never doubled as context', () => {
  const lead = recentCard('lead-same');
  const worker = RUNNING('w-same', { parentAgentSessionId: 'lead-same' });
  const { api } = loadAppFns({ state: { sessions: [lead, worker] } });
  const view = api.buildHomeFilteredView();
  view.workerPlan = api.homeWorkerPlan(view.sessions, view.fullSessions);
  view.pinnedRootIds = new Set();
  const units = api.homeLeadCards(view, 'recent');
  assert.equal(units.length, 1, 'only the lead is a top-level unit; its worker nests under it');
  assert.strictEqual(units[0].id, 'lead-same', 'the lead card itself');
  assert.ok(!units.some((u) => u && u.contextLead), 'no context unit when the lead is right here');
  const html = units.map((u) => api.homeCardUnitHtml(u, view)).join('');
  assert.match(html, /data-home-worker-toggle="lead-same"/, 'the lead carries the worker toggle');
  assert.equal((html.match(/data-open-session="w-same"/g) || []).length, 1, 'the worker is drawn exactly once');
});

test('shape: a worker with an empty parent id is leadless (Workers without a lead)', () => {
  const worker = RUNNING('w-noparent', { parentAgentSessionId: '' });
  const { api } = loadAppFns({ state: { sessions: [worker, recentCard('lead-y')] } });
  const view = api.buildHomeFilteredView();
  view.workerPlan = api.homeWorkerPlan(view.sessions, view.fullSessions);
  view.pinnedRootIds = new Set();
  assert.deepEqual(view.workerPlan.leadless.map((k) => k.id), ['w-noparent'], 'an empty parent id is leadless');
  assert.ok(!api.homeLeadCards(view, 'running').some((u) => u && u.id === 'w-noparent'), 'never a bare row');
});

test('shape: two workers sharing one absent lead collapse to ONE context-lead unit', () => {
  const lead = recentCard('lead-shared');
  const w1 = RUNNING('w-1', { parentAgentSessionId: 'lead-shared' });
  const w2 = RUNNING('w-2', { parentAgentSessionId: 'lead-shared' });
  const { api } = loadAppFns({ state: { sessions: [lead, w1, w2], homeCountFilter: 'running' } });
  const view = api.buildHomeFilteredView();
  view.pinnedRootIds = new Set();
  const html = api.homeCountSectionsHtml(view);
  assert.equal((html.match(/data-lead-context="1"/g) || []).length, 1, 'ONE context row per lead, not per worker');
  assert.ok(html.indexOf('data-open-session="w-1"') < html.indexOf('data-open-session="w-2"'), 'workers keep their order under it');
  assert.equal((html.match(/class="session-row"/g) || []).length, 3, 'one lead + two workers');
});

test('shape: a native subagent row nests under its drawn lead and is dropped when the lead is absent', () => {
  const lead = recentCard('lead-native', { nativeSubagents: { items: [{ key: 'k1', kind: 'agent', status: 'running' }] } });
  const { api } = loadAppFns({ state: { sessions: [lead] } });
  const plan = api.homeWorkerPlan([lead], [lead]);
  assert.equal(plan.nestedByParent.get('lead-native').length, 1, 'the native row nests under its drawn lead');
  // A native row whose lead is NOT drawn is dropped, never leadless (the raw rule the plan runs).
  const drawn = new Set(['y']);
  const gone = workerTree.groupWorkerRowsWithContext(
    [{ id: 'native:gone:k2', agentRole: 'native', parentId: 'gone' }], drawn, new Set(['gone']));
  assert.equal(gone.nestedByParent.size, 0, 'a native row is dropped when its lead is not drawn');
  assert.equal(gone.leadless.length, 0, 'and is never leadless');
});

// ── app.js does not grow, and context rows never write program-collapse state ─────────────

test('app.js stays within its file-size freeze and the context path writes no collapse state', () => {
  const lines = APP_SOURCE.split('\n').length;
  const freeze = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'file-size-freeze.json'), 'utf8'));
  assert.ok(freeze.files['public/m/app.js'] >= lines, `app.js (${lines}) is within its frozen ${freeze.files['public/m/app.js']} lines`);
  // The context-lead path is pure markup: it never reaches for the program-collapse store.
  const ctxStart = APP_SOURCE.indexOf('function homeLeadCards(');
  const ctxEnd = APP_SOURCE.indexOf('\n  }', ctxStart);
  assert.ok(!/CTMProgramCollapse|setOpen|setGroupOpen/.test(APP_SOURCE.slice(ctxStart, ctxEnd)),
    'homeLeadCards never writes program/group collapse state');
});
