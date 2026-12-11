'use strict';

// The sub-nav health pill, and the "one alert per condition"
// rule for the current issue.
//
// public/js/memda.js is an IIFE with no test seam, so the pure pieces (pillModel,
// the panel renderer, renderServiceAlerts) are lifted out of the SHIPPED source
// text (tests/helpers/source-slice.js) and evaluated against stubs — a regression
// in the shipped code fails here, not in a hand-rebuilt copy. The pill element
// itself is exercised against the real shell module over tests/helpers/mr-dom-shim.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice.js');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaShell = require('../public/js/memda/shell.js');

const MEMDA_JS_PATH = path.join(__dirname, '../public/js/memda.js');
const MEMDA_JS = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'memda.js'));
// The panel's own escaper is MemdaCore.esc (memda.js: `const esc = MemdaCore.esc`).
const MEMDA_CORE_JS = fs.readFileSync(path.join(__dirname, '../public/js/memda-core.js'), 'utf8');

function lifted(name) {
  return extractFunctionSource(MEMDA_JS, name, { kind: 'function', sourcePath: MEMDA_JS_PATH }).text;
}

// The panel's own escaper, evaluated from the module that ships it.
function loadEsc() {
  const source = extractFunctionSource(MEMDA_CORE_JS, 'esc', { kind: 'function', sourcePath: 'public/js/memda-core.js' }).text;
  const sandbox = {};
  vm.runInNewContext(`${source}\nthis.esc = esc;`, sandbox);
  return sandbox.esc;
}

// The alerts layer, evaluated from the shipped source with the panel's real
// escaper and only the DOM/document surface it actually touches. `setShell` stands
// in for the module's `_shell` (assigned by _ensureShell() in the real panel).
function loadAlertsLayer() {
  const sandbox = {
    console,
    esc: loadEsc(),
    document: { getElementById: () => null, querySelector: () => null },
  };
  vm.runInNewContext([
    'var _shell = null;',
    'var _serviceHealth = null;',
    'var _serviceAlerts = [];',
    'function renderStandupServiceAlerts() {}',
    'function renderHealthGroup() { return ""; }',
    lifted('serviceAlertDisplayTime'),
    lifted('serviceAlertSummaryMeta'),
    lifted('renderHealthIssue'),
    lifted('renderServiceHealthPanel'),
    lifted('pillModel'),
    lifted('syncHealthPill'),
    lifted('renderServiceAlerts'),
    'this.setShell = function (shell) { _shell = shell; };',
    'this.renderServiceAlerts = renderServiceAlerts;',
    'this.renderServiceHealthPanel = renderServiceHealthPanel;',
    'this.pillModel = pillModel;',
  ].join('\n'), sandbox);
  return sandbox;
}

function health(overrides) {
  return Object.assign({
    level: 'warning',
    title: 'Background services need review',
    message: 'Review provider history, disabled skills, or integrations below.',
    current_issue: null,
    disabled_skills: [],
    integration_alerts: [],
    provider_history: [],
    system_alerts: [],
  }, overrides || {});
}

// ── The model ──────────────────────────────────────────────────────────

test('pillModel is silent when there is nothing to act on (ok / info / absent)', () => {
  const layer = loadAlertsLayer();
  assert.equal(layer.pillModel(null), null, 'no reading → no pill');
  assert.equal(layer.pillModel(undefined), null);
  assert.equal(layer.pillModel({ level: 'ok', message: 'all good' }), null, 'ok is not an alert');
  assert.equal(layer.pillModel({ level: 'info', message: 'older history' }), null, 'info is not an alert');
  assert.equal(layer.pillModel({ level: '', message: 'x' }), null, 'an unknown level never guesses');
});

test('a current issue labels the pill with its title and carries the summary message', () => {
  const layer = loadAlertsLayer();
  const model = layer.pillModel(health({
    level: 'error',
    title: 'AI provider failed',
    message: 'DeepSeek timed out recently.',
    current_issue: { id: 'ai_provider:1', title: 'AI provider failed', message: 'DeepSeek timed out recently.' },
    // The counts are present but must NOT drive the label while an issue is current:
    // one condition, one label.
    disabled_skills: [{ id: 'skill:1' }],
    integration_alerts: [{ id: 'slack:1' }],
  }));
  assert.deepEqual(plain(model), {
    level: 'error',
    label: 'AI provider failed',
    title: 'DeepSeek timed out recently.',
  });
});

test('without a current issue the label counts disabled skills, integrations and error-class system alerts', () => {
  const layer = loadAlertsLayer();
  const model = layer.pillModel(health({
    message: '3 things need attention',
    disabled_skills: [{ id: 'skill:1' }, { id: 'skill:2' }],
    integration_alerts: [{ id: 'slack:1' }],
    system_alerts: [{ id: 'sys:1', severity: 'error' }, { id: 'sys:2', severity: 'warning' }],
  }));
  assert.equal(model.label, '4 health notices', 'skill + integration + one error-severity system alert');
  assert.equal(model.level, 'warning');
  assert.equal(model.title, '3 things need attention', 'the title attribute is the summary message');

  const one = layer.pillModel(health({ level: 'error', disabled_skills: [{ id: 'skill:1' }] }));
  assert.equal(one.label, '1 health notice', 'the singular is not "1 health notices"');
  assert.equal(one.level, 'error');
});

// ── The shell pill ─────────────────────────────────────────────────────

// Objects built inside the vm sandbox carry that realm's prototypes, which
// deepStrictEqual rejects even when the structure matches; compare plain copies.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function mountShell() {
  const root = document.createElement('div');
  const views = [
    { id: 'chat', title: 'Chat', mount() { return { unmount() {} }; } },
    { id: 'inbox', title: 'Inbox', mount() { return { unmount() {} }; } },
    { id: 'system', title: 'System', mount() { return { unmount() {} }; } },
  ];
  const shell = MemdaShell.create({ root, api: {}, views, initialView: 'chat' });
  return { root, shell };
}

test('the shell appends the pill after the view buttons and hides it when there is nothing to say', () => {
  const { root, shell } = mountShell();
  const subnav = root.querySelector('.memda-subnav');
  // The compact section switcher is the sub-nav's FIRST child on every
  // surface; the view buttons follow it, and nothing else is created while the
  // surface is healthy.
  assert.equal(subnav.children[0].className, 'memda-subnav-switch',
    'the switcher is the first sub-nav child');
  assert.equal(subnav.children.slice(1).map((c) => c.tagName).join(','), 'button,button,button',
    'one button per view, and nothing else while the surface is healthy');

  assert.equal(shell.setHealth(null), null, 'a null model is a no-op');
  assert.equal(subnav.children.length, 4, 'and creates no pill');

  const pill = shell.setHealth({ level: 'error', label: 'AI provider failed', title: 'DeepSeek timed out recently.' });
  assert.ok(pill, 'an error model creates the pill');
  assert.equal(pill.id, 'memda-health-pill');
  assert.equal(pill.className, 'memda-health-pill');
  assert.equal(pill.getAttribute('data-level'), 'error');
  assert.equal(pill.dataset.level, 'error', 'the level is the styling hook');
  assert.equal(pill.textContent, 'AI provider failed', 'the label is the issue title');
  assert.equal(pill.title, 'DeepSeek timed out recently.', 'the tooltip is the summary message');
  assert.equal(pill.hidden, false);
  assert.equal(subnav.children[subnav.children.length - 1], pill, 'the pill is the LAST sub-nav child');

  const warning = shell.setHealth({ level: 'warning', label: '2 health notices', title: '' });
  assert.equal(warning, pill, 'the same element is updated, not re-created');
  assert.equal(pill.getAttribute('data-level'), 'warning');
  assert.equal(pill.textContent, '2 health notices');

  shell.setHealth({ level: 'ok', label: 'should not show', title: '' });
  assert.equal(pill.hidden, true, 'ok/info hides the pill');
  assert.equal(subnav.children.filter((c) => c.id === 'memda-health-pill').length, 1, 'still exactly one pill');
});

test('clicking the pill opens the System view', () => {
  const { shell } = mountShell();
  const pill = shell.setHealth({ level: 'warning', label: '1 health notice', title: 'x' });
  assert.equal(typeof pill.onclick, 'function', 'the click is bound on the pill');
  pill.onclick();
  assert.deepEqual(shell.current(), { viewId: 'system', params: {} });
});

test('the pill label is TEXT, never markup', () => {
  const { root, shell } = mountShell();
  const hostile = '<img src=x onerror="alert(1)">';
  const pill = shell.setHealth({ level: 'error', label: hostile, title: hostile });
  assert.equal(pill.textContent, hostile, 'the raw string is the text');
  assert.equal((pill.children || []).length, 0, 'and it became no element');
  assert.equal(pill.innerHTML, '', 'nothing was written as HTML');
  assert.doesNotMatch(pill.outerHTML, /<img\s+src=x/, 'no injected element survives');
  assert.match(root.querySelector('.memda-subnav').outerHTML, /&lt;img/, 'it is escaped in the markup');
});

// ── The wiring ─────────────────────────────────────────────────────────

test('renderServiceAlerts pushes the pill model to the shell on every render', () => {
  const layer = loadAlertsLayer();
  const seen = [];
  layer.setShell({ setHealth: (model) => { seen.push(model); } });

  layer.renderServiceAlerts([], health({
    level: 'error',
    message: 'DeepSeek timed out recently.',
    current_issue: { id: 'ai_provider:1', title: 'AI provider failed', message: 'DeepSeek timed out recently.' },
  }));
  assert.deepEqual(plain(seen), [{ level: 'error', label: 'AI provider failed', title: 'DeepSeek timed out recently.' }],
    'the panel pushes its model, rather than the shell reaching back for the health');

  layer.renderServiceAlerts([], health({ level: 'ok', message: 'No current service blocker.' }));
  assert.equal(seen.length, 2, 'a healthy render still runs (it is what hides the pill)');
  assert.equal(seen[1], null, 'ok → null → hidden');

  // No shell yet (the panel has not been opened) must not throw.
  layer.setShell(null);
  assert.doesNotThrow(() => layer.renderServiceAlerts([], health({ level: 'error' })));
});

// ── One alert per condition ────────────────────────────────────────────

test('with a current issue the header keeps the section name and the meta line only', () => {
  const layer = loadAlertsLayer();
  const html = layer.renderServiceHealthPanel([], health({
    level: 'error',
    title: 'AI provider failed',
    message: 'DeepSeek timed out recently.',
    current_issue: {
      id: 'ai_provider:1', severity: 'error', title: 'AI provider failed', message: 'DeepSeek timed out recently.',
      provider: 'deepseek', model: 'deepseek-v4-pro', created_at: '2026-11-05T12:00:00Z',
    },
  }));

  assert.match(html, /Service Health/, 'the section name stays');
  assert.match(html, /current blocker/, 'the meta line stays');
  assert.equal(html.split('AI provider failed').length - 1, 1, 'the title renders exactly once (the card owns it)');
  assert.equal(html.split('DeepSeek timed out recently.').length - 1, 1, 'and so does the message');
  assert.doesNotMatch(html, /class="md-health-title"/, 'the header duplicate is gone');
  assert.doesNotMatch(html, /class="md-health-message"/, 'the header duplicate is gone');
});

test('without a current issue the header still carries the summary title and message', () => {
  const layer = loadAlertsLayer();
  const html = layer.renderServiceHealthPanel([], health({
    level: 'warning',
    title: 'Background services need review',
    message: 'Review provider history, disabled skills, or integrations below.',
  }));
  assert.equal(html.split('Background services need review').length - 1, 1);
  assert.equal(html.split('Review provider history, disabled skills, or integrations below.').length - 1, 1);
  assert.match(html, /class="md-health-title"/);
  assert.match(html, /class="md-health-message"/);
  assert.doesNotMatch(html, /md-health-current/, 'no issue card without a current issue');
});

// Runtime qualification executes actual files; the lifted-source cases above
// continue to pin their original, independent presentation contracts.
function runOwner(entry, options) {
  assert.ok(fs.existsSync(path.join(__dirname, 'helpers/browser-owner.js')),
    'physical browser-owner execution must be available');
  return require('./helpers/browser-owner.js').runBrowserOwner(path.isAbsolute(entry) ? path.relative(require('../../../tools/logical-source').repoRoot(), entry).split(path.sep).join('/') : entry, options);
}

test('physical Memda owner publishes its API and performs one causally completed alert read', async () => {
  const calls = [], timers = [], warnings = [];
  let resolveAlerts;
  const pending = new Promise(resolve => { resolveAlerts = resolve; });
  const owner = { preserved: true };
  const context = {
    window: { MD: owner, MemdaCore: { esc: loadEsc(), api: route => { calls.push(route); return pending; } } },
    document: { getElementById: () => null, querySelector: () => null },
    console: { warn: (...args) => warnings.push(args) },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout() {},
  };
  const { files } = runOwner(path.join(__dirname, '..', 'public', 'js', 'memda.js'), { context });
  assert.ok(files.length > 0);
  assert.equal(context.window.MD, owner, 'the original window-owned API object survives initialization');
  assert.equal(context.MD, undefined, 'a distinct globalThis does not gain the window-only API');
  assert.deepEqual(calls, ['/alerts']);
  assert.equal(typeof owner.refreshServiceAlerts, 'function');
  assert.equal(owner.activeModel(), null);
  owner.rememberActiveModel({ memda_model: 'fixture-model', memda_provider: 'fixture-provider' });
  assert.equal(owner.activeModel().model, 'fixture-model');
  resolveAlerts({ alerts: [], summary: health({ level: 'ok' }) });
  await pending;
  assert.deepEqual(warnings, []);
  assert.equal(timers.length, 1, 'the settled read schedules exactly one future poll');
  assert.equal(timers[0].delay, 60000, 'the production polling interval is preserved');
  assert.equal(typeof timers[0].callback, 'function');
});

test('physical Memda owner publishes MD and drives initial health and provider effects', async () => {
  const calls = [];
  const timers = [];
  const slot = { innerHTML: '' };
  const scheduled = [];
  const barrier = () => new Promise(resolve => scheduled.push(resolve));
  const initialHealth = barrier();
  const context = {
    window: { MemdaCore: {
      esc: loadEsc(),
      api(apiPath) {
        calls.push(apiPath);
        if (apiPath === '/alerts') return Promise.resolve({ alerts: [], summary: health({
          current_issue: { title: 'Physical health issue', message: 'Needs attention' },
        }) });
        assert.equal(apiPath, '/provider/status');
        return Promise.resolve({ configured: true, anyAvailable: false, setupAction: 'ready',
          providers: [{ providerId: 'local', lastError: 'unavailable' }] });
      },
    }, MemdaChatConversation: { rerender() { calls.push('rerender'); } } },
    document: { getElementById: id => id === 'memda-service-alerts-slot' ? slot : null,
      querySelector: () => null },
    console: { warn(...args) { assert.fail(args.join(' ')); } },
    setTimeout(callback, delay) {
      const timer = { callback, delay }; timers.push(timer);
      const resolve = scheduled.shift(); if (resolve) resolve();
      return timer;
    },
    clearTimeout() {},
  };
  const result = runOwner(path.join(__dirname, '..', 'public', 'js', 'memda.js'), { context });
  assert.equal(result.context, context);
  const we = context.window.MD;
  assert.ok(we);
  assert.equal(context.MD, undefined, 'the original owner publishes only on window');
  assert.deepEqual(calls, ['/alerts'], 'health starts immediately, provider polling is explicit');
  await initialHealth;
  assert.match(slot.innerHTML, /Physical health issue/);
  assert.equal(slot.innerHTML.split('Physical health issue').length - 1, 1);
  assert.equal(timers[0].delay, 60000);
  assert.equal(we.activeProviderIssue(), null);
  const providerUpdated = barrier();
  we.startProviderStatusPolling();
  await providerUpdated;
  assert.equal(we.activeProviderIssue().title, 'No AI provider available');
  assert.match(we.activeProviderIssue().rawMessage, /local: unavailable/);
  assert.deepEqual(calls, ['/alerts', '/provider/status', 'rerender']);
  we.stopProviderStatusPolling();
});
