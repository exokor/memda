'use strict';

// The Routing tab's "Helper rules"
// pill — one row per rule cell as Memda reports it, the Veto / Enable switches and the
// escaped-key guarantee.
//
// No jsdom in this tier: models-tab.js is loaded with vm + a string DOM stub the way
// tests/models-route-groups-ui.test.js loads the route-groups table, with the REAL escHtml from
// public/js/core/01-util.js (so an unescaped cell key fails this file) and a button stub that
// parses the rendered markup exactly like the browser would, so the wiring installed by
// _renderRoutingWorkflows is the wiring the test clicks.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
const SOURCE = readFrontendSource('js/app/models-tab.js'); // Static assertions only.
let modelsTabProgram;
let coreUtilProgram;
before(async () => {
  [modelsTabProgram, coreUtilProgram] = await Promise.all([
    captureFrontendProgram('js/app/models-tab.js'),
    captureFrontendProgram('js/core/01-util.js'),
  ]);
});

const WATCH_CELL = 'wait-watch|default|route-a';
const EXPLORE_CELL = 'explore|default|claude';

function decodeEntities(value) {
  return String(value)
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// The smallest DOM a render needs: an innerHTML string, plus buttons parsed out of it once per
// render (so the onclick the render installs is on the objects the test clicks).
function parseButtons(html) {
  const buttons = [];
  const tagRe = /<button\b([^>]*)>/g;
  const attrRe = /data-([a-z0-9-]+)="([^"]*)"/g;
  let tag;
  while ((tag = tagRe.exec(html))) {
    const dataset = {};
    let attr;
    attrRe.lastIndex = 0;
    while ((attr = attrRe.exec(tag[1]))) {
      dataset[attr[1].replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = decodeEntities(attr[2]);
    }
    buttons.push({ dataset, disabled: false, onclick: null });
  }
  return buttons;
}

function makeRenderElement() {
  const el = {
    innerHTML: '',
    _parsed: { html: null, buttons: [] },
  };
  el._buttons = function _buttons() {
    if (el._parsed.html !== el.innerHTML) el._parsed = { html: el.innerHTML, buttons: parseButtons(el.innerHTML) };
    return el._parsed.buttons;
  };
  el.querySelectorAll = function querySelectorAll(selector) {
    const single = /^\[data-([a-z0-9-]+)\]$/.exec(selector);
    if (!single) return [];
    const key = single[1].replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
    return el._buttons().filter((button) => key in button.dataset);
  };
  el.querySelector = function querySelector() { return null; };
  return el;
}

function loadHelperRulesPanel() {
  const start = SOURCE.indexOf('function _routingWorkflowPills()');
  const end = SOURCE.indexOf('function renderModelsSectionTabs(');
  assert.notEqual(start, -1, 'the routing pill list must exist in models-tab.js');
  assert.notEqual(end, -1, 'renderModelsSectionTabs must follow the routing section');

  const fetchCalls = [];
  let cellsResponse = { ok: true, cells: [] };
  let postResponse = { ok: true, cell: { cell_key: WATCH_CELL, state: 'off' } };
  let outcomesResponse = { ok: true, outcomes: [] };

  const context = {
    localStorage: { getItem() { return null; } },
    console,
    alert() { throw new Error('the panel must never alert'); },
    fetch(url, options) {
      fetchCalls.push({ url, options });
      const target = String(url);
      const body = target.indexOf('/outcomes') >= 0 ? outcomesResponse
        : (target.indexOf('/api/memda/helper-rules/cells/') === 0 ? postResponse : cellsResponse);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    },
    DOMPurify: { sanitize(value) { return value; } },
    document: {
      getElementById(id) { return id === 'models-routing-workflows' ? context._el : null; },
      querySelector() { return null; },
      createElement() { return { style: {}, append() {}, appendChild() {}, addEventListener() {}, showModal() {}, remove() {}, close() {} }; },
      body: { appendChild() {} },
    },
  };
  context._el = makeRenderElement();
  runFrontendProgram(coreUtilProgram, context);
  runFrontendProgram(modelsTabProgram, context);

  // Test controls operate on the real bindings after the whole program has executed.
  vm.runInContext(`
var __confirmCalls = [];
var __confirmAnswer = true;
this._renderRoutingWorkflows = _renderRoutingWorkflows;
this._loadHelperRules = _loadHelperRules;
this._routingConfirm = function (title, detail, label) { __confirmCalls.push({ title: title, detail: detail, label: label }); return Promise.resolve(__confirmAnswer); };
this._routingBindArmModelFilters = function () {};
this._routingWorkflowSelected = function () { return _routingWorkflows[0] || null; };
this.setConfirmAnswer = function (value) { __confirmAnswer = value; };
this.setPill = function (value) { _routingWorkflowPill = value; };
this.setCells = function (cells) { _helperRulesCells = cells; };
this.getCells = function () { return _helperRulesCells; };
this.getPill = function () { return _routingWorkflowPill; };
this.getConfirmCalls = function () { return __confirmCalls; };
`, context, { filename: 'helper-rules-test-controls' });

  context._fetchCalls = fetchCalls;
  context._setCellsResponse = function (response) { cellsResponse = response; };
  context._setPostResponse = function (response) { postResponse = response; };
  context._setOutcomesResponse = function (response) { outcomesResponse = response; };
  return context;
}

const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await new Promise((resolve) => setTimeout(resolve, 0)); };

function cellRow(html, cellKey) {
  const start = html.indexOf(`<tr data-helper-cell="${cellKey.replace(/"/g, '&quot;')}"`);
  assert.notEqual(start, -1, `no row rendered for ${cellKey}`);
  const end = html.indexOf('</tr>', start);
  return html.slice(start, end);
}

function payload(cells) {
  return { ok: true, cells: cells };
}

const ON_CELL = {
  cell_key: WATCH_CELL, kind: 'wait-watch', state: 'on', user_veto: 0, n_window: 12,
  metrics: { n_window: 12, precision: 0.9167 }, collecting: false, last_event: { to_state: 'on', reason: 'probe_passed', created_at: '2026-10-21 10:00:00' },
};
const COLLECTING_CELL = {
  cell_key: 'wait-watch|default|route-b', kind: 'wait-watch', state: 'probe', user_veto: 0, n_window: 3,
  metrics: { n_window: 3, precision: 0.5 }, collecting: true, last_event: null,
};
const VETOED_CELL = {
  cell_key: EXPLORE_CELL, kind: 'explore', state: 'off', user_veto: 1, n_window: 14,
  metrics: { n_window: 14, fallback_rate: 0.5, graded: 6, sufficient_rate: 0.8333 }, collecting: false, last_event: { to_state: 'off', reason: 'user_veto', created_at: '2026-10-21 11:00:00' },
};

test('selecting the Helper rules pill renders one row per cell with n, state and its rate', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([ON_CELL, COLLECTING_CELL, VETOED_CELL]));

  ctx._renderRoutingWorkflows();
  const pill = ctx._el.querySelectorAll('[data-routing-pill]').find((button) => button.dataset.routingPill === 'helper-rules');
  assert.ok(pill, 'the Routing tab must offer a Helper rules pill');
  pill.onclick();
  await flush();

  const html = ctx._el.innerHTML;
  assert.match(html, /Helper rules/);
  assert.equal(ctx.getPill(), 'helper-rules');
  for (const cell of [ON_CELL, COLLECTING_CELL, VETOED_CELL]) {
    assert.equal(html.split(`<tr data-helper-cell="${cell.cell_key}"`).length - 1, 1, `exactly one row for ${cell.cell_key}`);
  }
  assert.equal(html.split('<tr data-helper-cell=').length - 1, 3);

  const onRow = cellRow(html, WATCH_CELL);
  assert.match(onRow, />91\.7%</);
  assert.match(onRow, />wait-watch</);
  assert.match(onRow, /#9ece6a/);
  assert.match(onRow, /data-helper-action="veto"/);
  assert.doesNotMatch(onRow, /data-helper-action="enable"/);
  assert.match(onRow, /probe_passed/);

  const exploreRow = cellRow(html, EXPLORE_CELL);
  assert.match(exploreRow, /fallback 50\.0%/);
  assert.match(exploreRow, /sufficient 83\.3%/);
  assert.match(exploreRow, /#f7768e/);
  assert.match(exploreRow, /· vetoed/);
  assert.match(exploreRow, /data-helper-action="enable"/);
});

test('a collecting cell shows "collecting" instead of a rate', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([COLLECTING_CELL]));
  ctx.setCells(null);
  ctx.setPill('helper-rules');
  await ctx._loadHelperRules();

  const row = cellRow(ctx._el.innerHTML, COLLECTING_CELL.cell_key);
  // The column reports the evaluator's measurability verdict, not the window size.
  assert.match(row, />collecting</);
  assert.doesNotMatch(row, /%/, 'a collecting row must not show a percentage');
  assert.match(row, /#e0af68/, 'a probing cell carries the probe colour');
});

test('Veto asks for confirmation, POSTs the encoded key and re-fetches the list', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([ON_CELL]));
  ctx.setCells(null);

  ctx._renderRoutingWorkflows();
  ctx._el.querySelectorAll('[data-routing-pill]').find((button) => button.dataset.routingPill === 'helper-rules').onclick();
  await flush();
  assert.equal(ctx._fetchCalls.filter((call) => call.url === '/api/memda/helper-rules/cells').length, 1);

  const veto = ctx._el.querySelectorAll('[data-helper-action]').find((button) => button.dataset.helperAction === 'veto');
  assert.ok(veto, 'an on cell must offer Veto');
  assert.equal(veto.dataset.helperCell, WATCH_CELL);
  veto.onclick();
  await flush();

  assert.equal(ctx.getConfirmCalls().length, 1, 'Veto goes through _routingConfirm before the POST');
  assert.equal(veto.disabled, true, 'the button is disabled while the request is in flight');
  // Copied out of the vm realm: the option bag is a context object, so a direct deepEqual
  // would compare prototypes rather than the request the panel actually made.
  const posts = ctx._fetchCalls
    .filter((call) => call.options && call.options.method === 'POST')
    .map((call) => ({ url: call.url, method: call.options.method }));
  assert.deepEqual(posts, [{ url: `/api/memda/helper-rules/cells/${encodeURIComponent(WATCH_CELL)}/veto`, method: 'POST' }]);
  assert.equal(ctx._fetchCalls.filter((call) => call.url === '/api/memda/helper-rules/cells').length, 2, 'the list is re-fetched after the veto');
});

test('a declined confirmation sends nothing', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([ON_CELL]));
  ctx.setConfirmAnswer(false);
  ctx.setCells([ON_CELL]);
  ctx.setPill('helper-rules');
  ctx._renderRoutingWorkflows();
  ctx._el.querySelectorAll('[data-helper-action]').find((button) => button.dataset.helperAction === 'veto').onclick();
  await flush();
  assert.equal(ctx._fetchCalls.filter((call) => call.options && call.options.method === 'POST').length, 0);
});

test('a failed switch renders a one-line inert message, never an alert', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([ON_CELL]));
  ctx._setPostResponse({ ok: false, error: 'cell_key_invalid' });
  ctx.setCells([ON_CELL]);
  ctx.setPill('helper-rules');
  ctx._renderRoutingWorkflows();
  ctx._el.querySelectorAll('[data-helper-action]').find((button) => button.dataset.helperAction === 'veto').onclick();
  await flush();

  // The harness's `alert` throws, so reaching it would fail this test rather than pass it.
  assert.match(ctx._el.innerHTML, /cell_key_invalid/);
  assert.equal(ctx._fetchCalls.filter((call) => call.url === '/api/memda/helper-rules/cells').length, 0, 'a refused write never re-fetches');
});

test('a hostile cell key renders as text, never as an element', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([{ ...ON_CELL, cell_key: '<img src=x onerror="alert(1)">' }]));
  ctx.setCells(null);
  ctx.setPill('helper-rules');
  await ctx._loadHelperRules();

  const html = ctx._el.innerHTML;
  assert.doesNotMatch(html, /<img/i, 'the raw tag must never reach the DOM');
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

// --- the rate column and the outcomes disclosure -----------

/** Load the Helper rules pill with a fixed cell list, the way the panel's own loader does. */
async function renderCells(ctx, cells) {
  ctx._setCellsResponse(payload(cells));
  ctx.setCells(null);
  ctx.setPill('helper-rules');
  await ctx._loadHelperRules();
  return ctx._el.innerHTML;
}

const COLLECTING_EXPLORE = {
  cell_key: EXPLORE_CELL, kind: 'explore', state: 'on', user_veto: 0, n_window: 20, label_version: 1,
  metrics: { n_window: 20, unmeasured: 20, abandoned: 0, open: 0, measurable: false, collecting: true },
  collecting: true, last_event: null,
};

const MEASURED_EXPLORE = {
  cell_key: EXPLORE_CELL, kind: 'explore', state: 'on', user_veto: 0, n_window: 20, label_version: 2,
  metrics: { n_window: 20, closed: 17, fallback: 0, fallback_rate: 0.069, unmeasured: 3, abandoned: 2, graded: 0, grade_unavailable: 0, measurable: true, collecting: false },
  collecting: false, last_event: null,
};

test('a collecting explore cell names the rows that measure nothing', async () => {
  const ctx = loadHelperRulesPanel();
  const html = await renderCells(ctx, [COLLECTING_EXPLORE]);

  const row = cellRow(html, EXPLORE_CELL);
  assert.match(row, /collecting · unmeasured 20/);
  assert.doesNotMatch(row, /%/, 'a collecting row must not show a percentage');
});

test('a measured explore cell shows its fallback rate next to unmeasured and abandoned counts', async () => {
  const ctx = loadHelperRulesPanel();
  const html = await renderCells(ctx, [MEASURED_EXPLORE]);

  const row = cellRow(html, EXPLORE_CELL);
  assert.match(row, /fallback 6\.9% · unmeasured 3 · abandoned 2/);
});

test('a wait-watch cell shows its precision and the watched spend when it has one', async () => {
  const ctx = loadHelperRulesPanel();
  const cell = { ...ON_CELL, metrics: { n_window: 12, labelled: 12, precision: 0.9167, watcher_usd_window: 0.03 } };
  const html = await renderCells(ctx, [cell]);

  const row = cellRow(html, WATCH_CELL);
  assert.match(row, /91\.7% · \$0\.0300 watched/);
});

test('every cell row offers an Outcomes disclosure that fetches its window and escapes every value', async () => {
  const ctx = loadHelperRulesPanel();
  ctx._setCellsResponse(payload([ON_CELL, VETOED_CELL]));
  ctx._renderRoutingWorkflows();
  ctx._el.querySelectorAll('[data-routing-pill]').find((button) => button.dataset.routingPill === 'helper-rules').onclick();
  await flush();

  const buttons = ctx._el.querySelectorAll('[data-helper-outcomes]');
  assert.deepEqual(
    buttons.map((button) => button.dataset.helperOutcomes),
    [WATCH_CELL, EXPLORE_CELL],
    'one Outcomes button per cell row',
  );

  ctx._setOutcomesResponse({ ok: true, outcomes: [
    {
      seq: 7, decision: 'handoff', label: null, report_rows: 3, label_version: 2, created_at: '2026-10-24 10:00:00',
      facts: { terminal_status: 'report_ready', report_source: 'report', wait_variant: 'wait_no_id', harness: 'claude' },
    },
    {
      seq: 8, decision: '<img src=x onerror="alert(1)">', label: null, report_rows: null, label_version: 1, created_at: null,
      facts: { terminal_status: '<b>pwn</b>' },
    },
  ] });
  buttons[0].onclick();
  await flush();

  assert.deepEqual(
    ctx._fetchCalls.filter((call) => String(call.url).indexOf('/outcomes') >= 0).map((call) => call.url),
    [`/api/memda/helper-rules/cells/${encodeURIComponent(WATCH_CELL)}/outcomes?limit=20`],
    'the disclosure reads the cell window at the documented limit',
  );

  const html = ctx._el.innerHTML;
  assert.match(html, /report_ready/);
  assert.match(html, /wait_no_id/);
  assert.match(html, /<td>v2<\/td>/);
  assert.match(html, /2026-10-24 10:00:00/);
  assert.match(html, /<td>-<\/td>/, 'a null report_rows renders as a dash');
  assert.doesNotMatch(html, /<img/i, 'the raw tag must never reach the DOM');
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /&lt;b&gt;pwn&lt;\/b&gt;/);
  // The row for the other cell stays collapsed: only the clicked cell fetched a window.
  assert.equal(ctx._fetchCalls.filter((call) => String(call.url).indexOf('/outcomes') >= 0).length, 1);

  // Clicking the open cell's button again collapses it.
  ctx._el.querySelectorAll('[data-helper-outcomes]').find((button) => button.dataset.helperOutcomes === WATCH_CELL).onclick();
  assert.doesNotMatch(ctx._el.innerHTML, /report_ready/, 'a second click collapses the disclosure');
});
