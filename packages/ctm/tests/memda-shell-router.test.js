'use strict';

// Legacy-id mapping onto the
// redesigned surfaces, and localStorage `memda-view` restore including a legacy
// value. The mapper is `MemdaShell.mapLegacyId` (moved out of the
// retired legacy view adapter).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readLogicalSource } = require('./helpers/source-slice.js');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaShell = require('../public/js/memda/shell.js');
const MemdaLocation = require('../public/js/memda/location.js');
const MemdaChatView = require('../public/js/memda/views/chat.js');
const MemdaInboxView = require('../public/js/memda/views/inbox.js');
const MemdaJobsView = require('../public/js/memda/views/jobs.js');
const MemdaConnectionsView = require('../public/js/memda/views/connections.js');
const MemdaSkillsView = require('../public/js/memda/views/skills.js');
const MemdaMemoryView = require('../public/js/memda/views/memory.js');
const MemdaSystemView = require('../public/js/memda/views/system.js');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// ── Test helpers ────────────────────────────────────────────────────
// public/js/memda.js is an IIFE with no test seam, so the poller teardown and the
// view-building wiring are lifted out of the shipped source text and evaluated
// against stubbed globals. That way the code under test is the code that ships:
// a regression that re-adds MD.stopProviderStatusPolling() to a tab teardown
// fails this test instead of silently passing a hand-rebuilt copy of the wiring.
const MEMDA_JS = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'memda.js'));
// The conversation (composer included) moved out of memda.js into the
// shared module the Chat view mounts; assertions about the chat composer's source
// follow it there.
const CHAT_CONVERSATION_JS = fs.readFileSync(
  path.join(__dirname, '../public/js/memda/chat-conversation.js'), 'utf8');
// The single list of views lives in the shell module (`VIEW_GLOBALS` +
// `defaultViews`), so the "which native module is this surface" assertions below
// read it there; memda.js keeps a cached delegate to it.
const MEMDA_SHELL_JS = fs.readFileSync(
  path.join(__dirname, '../public/js/memda/shell.js'), 'utf8');

function extractSpan(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `memda.js: marker not found: ${marker}`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`memda.js: unterminated span for ${marker}`);
}

function topLevelFunctionSource(name) {
  return extractSpan(MEMDA_JS, `function ${name}(`);
}

function assignedFunctionSource(name) {
  return extractSpan(MEMDA_JS, `MD.${name} = function(`);
}

function loadMemdaTeardownHarness(opts) {
  const options = opts || {};
  const calls = [];
  const renderNoop = () => {};
  const script = [
    'var _thinkingTimer = null;',
    'var _shell = null;',
    'var _shellViews = null;',
    'var _inboxBadgeTimer = null;',
    'var MEMDA_BASE = "";',
    extractSpan(MEMDA_JS, 'function _mapMemdaView('),
    extractSpan(MEMDA_JS, 'function _buildMemdaViews('),
    extractSpan(MEMDA_JS, 'function _memdaStorage('),
    extractSpan(MEMDA_JS, 'function _memdaTransport('),
    extractSpan(MEMDA_JS, 'function _ensureShell('),
    extractSpan(MEMDA_JS, 'MD.startInboxBadgePolling = function('),
    extractSpan(MEMDA_JS, 'MD.pausePollers = function('),
    'return {',
    '  buildViews: _buildMemdaViews,',
    '  startInboxBadgePolling: MD.startInboxBadgePolling,',
    '  pausePollers: MD.pausePollers,',
    '  getInboxBadgeTimer: function () { return _inboxBadgeTimer; },',
    '};',
  ].join('\n');

  const MD = {
    renderSkills: renderNoop,
    // MD.renderBrain / MD.renderEntities / MD.renderTimeline /
    // MD.renderQuestions are gone — Memory is the native views/memory.js module.
    // MD.renderStatus / MD.renderHealth / MD.renderEval are gone — System is
    // the native views/system.js module. The change deleted the whole Listening
    // product, MD.renderListening included, so no legacy renderer is stubbed here.
    stopProviderStatusPolling() { calls.push('provider-stop'); },
  };
  const panelRoot = document.createElement('div');
  const intervals = [];
  const mockDocument = {
    createElement: shim.createElement,
    getElementById: () => panelRoot,
  };
  const windowStub = Object.assign({
    MemdaChatView,
    MemdaInboxView,
    MemdaJobsView,
    MemdaConnectionsView,
    MemdaSkillsView,
    MemdaMemoryView,
    MemdaSystemView,
    MemdaShell: {
      // The single list of views lives in the shell module; `_buildMemdaViews`
      // is a cached delegate to it. Wired to the real function (over this stub's
      // view globals) so the case still pins the shipped wiring, not a copy of it.
      defaultViews: MemdaShell.defaultViews,
      // `_ensureShell` gates on MemdaShell.mapLegacyId (the retired
      // adapter module's job, moved into the shell), so the stub carries the real one.
      mapLegacyId: MemdaShell.mapLegacyId,
      create: (createOpts) => {
        calls.push(['shell-create', (createOpts.views || []).map((v) => v.id)]);
        return {
          refreshBadges: () => { calls.push('refresh-badges'); },
          current: () => ({ viewId: 'chat', params: {} }),
          show: () => {},
        };
      },
    },
  }, options.window || {});
  const api = new Function('window', 'MD', 'clearInterval', 'setInterval', 'document', script)(
    windowStub,
    MD,
    (timer) => { clearInterval(timer); calls.push(['clearInterval', timer]); },
    (fn, ms) => { const timer = { fn, ms }; intervals.push(timer); calls.push(['setInterval', ms]); return timer; },
    mockDocument,
  );
  return { api, calls, intervals };
}

// Every row of the surface mapping table.
const MAPPING = [
  ['chat', 'chat', {}],
  ['skills', 'skills', {}],
  ['tasks', 'jobs', {}],
  ['mcp', 'connections', {}],
  ['brain', 'memory', { tab: 'knowledge' }],
  ['entities', 'memory', { tab: 'entities' }],
  ['timeline', 'memory', { tab: 'timeline' }],
  ['questions', 'memory', { tab: 'conflicts' }],
  ['status', 'system', { tab: 'status' }],
  ['health', 'system', { tab: 'health' }],
  ['actions', 'system', {}],
  ['eval', 'system', {}],
];

test('legacy ids map to the six redesigned surfaces', () => {
  for (const [legacy, viewId, params] of MAPPING) {
    assert.deepEqual(MemdaShell.mapLegacyId(legacy), { viewId, params }, legacy);
  }
});

test('mapLegacyId returns a fresh params object per call', () => {
  // A mapped tab entry must not leak its own object out (a caller that mutates
  // the result would otherwise rewrite the map for everyone).
  const first = MemdaShell.mapLegacyId('brain');
  const second = MemdaShell.mapLegacyId('brain');
  assert.deepEqual(first, { viewId: 'memory', params: { tab: 'knowledge' } });
  assert.notEqual(first, second, 'a new result object every call');
  assert.notEqual(first.params, second.params, 'a new params object every call');
  first.params.tab = 'mutated';
  assert.deepEqual(MemdaShell.mapLegacyId('brain'), { viewId: 'memory', params: { tab: 'knowledge' } },
    'mutating one result does not change the next');

  // Unknown ids get a fresh empty params object too.
  const a = MemdaShell.mapLegacyId('no-such-view');
  const b = MemdaShell.mapLegacyId('no-such-view');
  assert.deepEqual(a, { viewId: 'no-such-view', params: {} });
  assert.notEqual(a.params, b.params, 'unknown ids also get a fresh params object');
});

test('unknown / already-new ids pass through unchanged', () => {
  assert.deepEqual(MemdaShell.mapLegacyId('jobs'), { viewId: 'jobs', params: {} });
  assert.deepEqual(MemdaShell.mapLegacyId('memory'), { viewId: 'memory', params: {} });
  assert.deepEqual(MemdaShell.mapLegacyId('connections'), { viewId: 'connections', params: {} });
  // The Listening product is gone, so its legacy id no longer maps onto a
  // System tab — it passes through like any other id the redesign does not own.
  assert.deepEqual(MemdaShell.mapLegacyId('listening'), { viewId: 'listening', params: {} });
});

test('shell.show via the legacy delegate lands on the mapped surface', () => {
  const root = document.createElement('div');
  const mk = (id) => ({ id, title: id, mount() { return { unmount() {} }; } });
  const shell = MemdaShell.create({
    root,
    api: {},
    views: [mk('chat'), mk('memory'), mk('system'), mk('jobs'), mk('connections'), mk('skills')],
    initialView: 'chat',
    mapView: MemdaShell.mapLegacyId,
  });
  shell.show('brain');
  assert.deepEqual(shell.current(), { viewId: 'memory', params: { tab: 'knowledge' } });
  shell.show('entities');
  assert.deepEqual(shell.current(), { viewId: 'memory', params: { tab: 'entities' } });
  shell.show('actions');
  assert.deepEqual(shell.current(), { viewId: 'system', params: {} });
});

test('storage restore of memda-view, including legacy value "brain"', () => {
  const store = {
    _v: {},
    get(k) { return this._v[k]; },
    set(k, v) { this._v[k] = v; },
  };
  store.set('memda-view', 'brain');

  const root = document.createElement('div');
  const mk = (id) => ({ id, title: id, mount() { return { unmount() {} }; } });
  const shell = MemdaShell.create({
    root,
    api: {},
    views: [mk('chat'), mk('memory'), mk('system'), mk('jobs'), mk('connections'), mk('skills')],
    initialView: 'chat',
    storage: store,
    mapView: MemdaShell.mapLegacyId,
  });

  assert.deepEqual(shell.current(), { viewId: 'memory', params: { tab: 'knowledge' } });
  assert.equal(root.querySelector('[data-memda-view="memory"]').classList.contains('active'), true);

  // And a subsequent navigation persists the new (new-style) id.
  shell.show('skills');
  assert.equal(store.get('memda-view'), 'skills');
});

test('storage restore of a new-style id is honoured', () => {
  const store = {
    _v: { 'memda-view': 'jobs' },
    get(k) { return this._v[k]; },
    set(k, v) { this._v[k] = v; },
  };
  const root = document.createElement('div');
  const mk = (id) => ({ id, title: id, mount() { return { unmount() {} }; } });
  const shell = MemdaShell.create({
    root,
    api: {},
    views: [mk('chat'), mk('jobs')],
    initialView: 'chat',
    storage: store,
    mapView: MemdaShell.mapLegacyId,
  });
  assert.deepEqual(shell.current(), { viewId: 'jobs', params: {} });
});

// ── Routing ────────────────────────────────────────────────────────────

test('leaving System does not stop panel-wide provider polling', () => {
  const { api, calls } = loadMemdaTeardownHarness();
  const views = api.buildViews();
  const root = document.createElement('div');
  const shell = MemdaShell.create({
    root,
    api: {},
    views,
    initialView: 'chat',
    mapView: MemdaShell.mapLegacyId,
  });

  shell.show('system');
  // Mounting System must not disturb panel-wide polling. (The shell mounts with an
  // empty api here, so the view's own reads reject and it renders its failure lines —
  // the point of the case is what System's lifecycle does to the panel, not the read.)
  shell.show('chat');

  // The regression: System -> Chat used to run the Status tab's onUnmount, which
  // called MD.stopProviderStatusPolling() and killed the provider banner and the
  // Chat provider-issue updates for the rest of the panel session. The change deleted
  // that teardown with the legacy System renderers; the panel-wide poller must
  // still be alive after leaving System.
  assert.equal(calls.includes('provider-stop'), false,
    'leaving System must NOT stop provider polling (it is panel-wide, not tab-scoped)');

  // Panel-wide teardown (MD.pausePollers, run when the user leaves the MEMDA tab)
  // still stops provider polling, exactly as on HEAD.
  api.pausePollers();
  assert.equal(calls.includes('provider-stop'), true, 'MD.pausePollers still stops provider polling');
});

test('no legacy Memda renderer is left for the redesigned surfaces', () => {
  // A legacy view wrapper's "Loading..." placeholder was only replaced by a
  // renderer that writes over the container's content, so every surface the
  // redesign owns must have stopped going through it at all. The change removed the
  // task renderers, the skill renderers, and the memory renderers — with
  // the memory family gone (renderBrain / renderEntities / renderTimeline /
  // renderQuestions and their content helpers), nothing under MD. remains that a
  // legacy wrapper could mount.
  for (const name of ['renderBrain', 'renderEntities', 'renderTimeline', 'renderQuestions']) {
    assert.throws(() => assignedFunctionSource(name), /marker not found/,
      `MD.${name} must be deleted with its legacy surface`);
  }
  for (const name of ['renderBrainContent', 'renderBrainActions', 'renderTimelineContent', 'renderQuestionsContent', 'renderPersonasSection']) {
    assert.throws(() => topLevelFunctionSource(name), /marker not found/,
      `${name} must be deleted with its legacy surface`);
  }
  // Removed the last one: System is the native views/system.js module, so no
  // surface in memda.js mounts through a legacy view wrapper any more. The change then
  // deleted the wrapper module itself; the id mapping it also carried is now
  // MemdaShell.mapLegacyId.
  for (const name of ['renderStatus', 'renderStatusContent', 'renderHealth', 'renderSchedulerCard', 'renderEval']) {
    assert.throws(() => assignedFunctionSource(name), /marker not found/,
      `MD.${name} must be deleted with its legacy surface`);
  }
  // Deleted the Listening product: its legacy renderer and the detail /
  // speaker-label / dictation handlers that only it used are gone from memda.js.
  // Composer dictation now lives in public/js/memda/dictation.js.
  for (const name of ['renderListening', '_startTranscriptionProgress', '_showRecordingDetail', '_showSpeakerLabelModal', '_toggleChatDictation']) {
    assert.throws(() => assignedFunctionSource(name), /marker not found/,
      `MD.${name} must be deleted with the Listening product`);
  }
  // A quoted path, not merely the word: `status/health/listening/actions` in a
  // comment is prose, but `'/listening/recordings'` is a route that must be gone.
  assert.doesNotMatch(MEMDA_JS, /['"`]\/listening\//,
    'no /listening/* route is called from memda.js any more');
  assert.match(CHAT_CONVERSATION_JS, /window\.MemdaDictation\.attach\(/,
    'the chat composer takes its mic from the shared dictation module');
  assert.doesNotMatch(MEMDA_JS, /window\.MemdaDictation\.attach\(/,
    'and the composer (with its mic) is no longer in memda.js');
  // The legacy view adapter (its `view` / `tabsView` wrappers and the
  // `viewId -> surface` map) is gone; the map is `MemdaShell.mapLegacyId` now.
  assert.doesNotMatch(MEMDA_JS, /tabsView/,
    'no shell surface goes through a legacy tabsView wrapper any more');
  // The view list (and with it every `window.MemdaXView` reference)
  // moved into the shell module, and memda.js is a cached delegate to it. Pin both
  // halves of that seam: the one list, and the one call site that reads it.
  assert.match(MEMDA_SHELL_JS, /'MemdaSystemView'/, 'System is the native MemdaSystemView module');
  assert.match(MEMDA_JS, /window\.MemdaShell\.defaultViews\(window\)/,
    'memda.js builds its view list from the ONE list in the shell module');
});

test('a throwing view.mount reports and still marks the tab active + persists', () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args); };
  try {
    const root = document.createElement('div');
    const store = {
      _v: {},
      get(k) { return this._v[k]; },
      set(k, v) { this._v[k] = v; },
    };
    const views = [
      { id: 'chat', title: 'Chat', mount() { return { unmount() {} }; } },
      { id: 'jobs', title: 'Jobs', mount() { throw new Error('boom'); } },
    ];
    const shell = MemdaShell.create({ root, api: {}, views, initialView: 'chat', storage: store });

    assert.doesNotThrow(() => shell.show('jobs'), 'a throwing mount must not escape the shell');

    const empty = root.querySelector('.memda-body').querySelector('.memda-empty');
    assert.ok(empty, 'a .memda-empty node is rendered into the body');
    assert.equal(empty.textContent, 'This view failed to load.');

    assert.equal(root.querySelector('[data-memda-view="jobs"]').classList.contains('active'), true,
      'the tab is still marked active');
    assert.equal(store.get('memda-view'), 'jobs', 'the view is still persisted');

    assert.equal(logged.length, 1, 'exactly one REPORT');
    assert.equal(logged[0][0], '[memda-shell] mount failed');
    assert.equal(logged[0][1], 'jobs');
    assert.equal(logged[0][2] && logged[0][2].message, 'boom');

    // The shell stays usable afterwards.
    shell.show('chat');
    assert.deepEqual(shell.current(), { viewId: 'chat', params: {} });
    assert.equal(root.querySelector('[data-memda-view="chat"]').classList.contains('active'), true);
  } finally {
    console.error = originalError;
  }
});

// ── The Inbox surface and its nav badge poller ──────────────────────

test('the Inbox is the second nav surface, right after Chat', () => {
  const { api } = loadMemdaTeardownHarness();
  const views = api.buildViews();
  assert.deepEqual(views.map((v) => v.id),
    ['chat', 'inbox', 'jobs', 'skills', 'memory', 'connections', 'system'],
    'the native Inbox sits between Chat and Jobs');
  // Chat is the native threaded view module (no legacy adapter, no
  // MD.renderChat) — moved the conversation pane into the shared
  // public/js/memda/chat-conversation.js module, which this view mounts.
  assert.equal(views[0], MemdaChatView, 'Chat is the native chat view, not a legacy adapter');
  const inbox = views[1];
  assert.equal(inbox, MemdaInboxView, 'it is the native view module, not a legacy adapter');
  assert.equal(typeof inbox.badge, 'function', 'it is the view that carries the unread badge');

  // And it reaches the DOM as a real nav button.
  const root = document.createElement('div');
  const shell = MemdaShell.create({ root, api: {}, views, initialView: 'chat', mapView: MemdaShell.mapLegacyId });
  assert.ok(root.querySelector('[data-memda-view="inbox"]'));
  assert.deepEqual(shell.current(), { viewId: 'chat', params: {} });
});

test('startInboxBadgePolling refreshes badges at once and then every 30 s; pausePollers clears it', () => {
  const { api, calls, intervals } = loadMemdaTeardownHarness();
  api.startInboxBadgePolling();

  assert.deepEqual(calls.filter((c) => c === 'refresh-badges').length, 1, 'one immediate refresh on start');
  assert.deepEqual(calls.filter((c) => Array.isArray(c) && c[0] === 'setInterval'), [['setInterval', 30000]]);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 30000, 'the badge poller is a 30 s timer');

  const timer = api.getInboxBadgeTimer();
  assert.ok(timer, 'the timer id is held in _inboxBadgeTimer');

  // The tick refreshes the shell badges (panel-wide: "what needs me?").
  timer.fn();
  assert.equal(calls.filter((c) => c === 'refresh-badges').length, 2);

  // Starting again replaces the timer rather than stacking a second one.
  api.startInboxBadgePolling();
  assert.deepEqual(calls.filter((c) => c[0] === 'clearInterval'), [['clearInterval', timer]], 'the old timer is cleared');
  assert.equal(intervals.length, 2);

  // Leaving the MEMDA panel stops it.
  const liveTimer = api.getInboxBadgeTimer();
  api.pausePollers();
  assert.equal(api.getInboxBadgeTimer(), null, 'the badge poller is cleared on panel teardown');
  assert.equal(calls.filter((c) => Array.isArray(c) && c[0] === 'clearInterval' && c[1] === liveTimer).length, 1);
  assert.equal(calls.includes('provider-stop'), true, 'the panel-wide teardown still stops provider polling');
});

// ── The Jobs surface ────────────────────────────────────────────────
//
// The Jobs and Connections cases live in this file rather than a new
// `tests/memda-jobs-view.test.js`, because `packages/ctm/tests/` is
// already AT its `*.test.js` ceiling (lint/test-file-count-baseline.json,
// tests: 1259) and this change deletes no `*.test.js` file from this tier, so a new
// file would trip the ratchet with no compensating deletion. This is an
// existing view/router test file.

function deferredJob() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function job(overrides) {
  return Object.assign({
    id: 'job_0000000000000001',
    name: 'Morning briefing',
    action_kind: 'prompt',
    action_ref: null,
    prompt: 'Summarize my day',
    trigger_kind: 'calendar',
    trigger_spec: 'daily at 07:00',
    delivery: 'inbox',
    enabled: 1,
    paused_reason: null,
    paused_at_ms: null,
    requires_connection: null,
    next_run_at_ms: Date.now() + 5 * 60 * 1000,
    last_run_at_ms: null,
    last_ok_at_ms: null,
    consecutive_failures: 0,
    probe_attempts: 0,
    timeout_ms: 600000,
    source: 'owner',
    legacy_ref: null,
    last_run: null,
  }, overrides || {});
}

// Fake transport: records every call and answers from `handler`.
function jobsApi(handler) {
  const calls = [];
  const answer = (method, apiPath, body) => Promise.resolve(handler ? handler(method, apiPath, body) : { jobs: [], runs: [] });
  return {
    calls,
    get(apiPath, opts) { calls.push({ method: 'GET', path: apiPath, opts }); return answer('GET', apiPath); },
    post(apiPath, body, opts) { calls.push({ method: 'POST', path: apiPath, body, opts }); return answer('POST', apiPath, body); },
    patch(apiPath, body, opts) { calls.push({ method: 'PATCH', path: apiPath, body, opts }); return answer('PATCH', apiPath, body); },
    del(apiPath, opts) { calls.push({ method: 'DELETE', path: apiPath, opts }); return answer('DELETE', apiPath); },
  };
}

function jobsCtx(api) {
  let current = true;
  return {
    api,
    signal: { aborted: false },
    surface: 'desktop',
    params: {},
    isCurrent() { return current; },
    navigate() {},
    refreshBadges() {},
    _setCurrent(value) { current = value; },
  };
}

function mountJobs(api, ctx) {
  const container = document.createElement('div');
  const handle = MemdaJobsView.mount(container, ctx || jobsCtx(api));
  return { container, handle };
}

function jobRows(container) { return container.querySelectorAll('.md-jobs-row'); }

test('the Jobs surface is the native view module, not a legacy adapter', () => {
  const { api } = loadMemdaTeardownHarness();
  const views = api.buildViews();
  assert.deepEqual(views.map((v) => v.id),
    ['chat', 'inbox', 'jobs', 'skills', 'memory', 'connections', 'system']);
  const jobs = views[2];
  assert.equal(jobs, MemdaJobsView, 'it is the native view module, not a legacy view wrapper');
  assert.equal(jobs.id, 'jobs');
  assert.equal(jobs.title, 'Jobs');
  assert.equal(typeof jobs.mount, 'function');
  assert.equal(jobs.mount.length, 2, 'mount(container, ctx)');
  // The legacy `tasks` id still lands on the Jobs surface.
  assert.deepEqual(MemdaShell.mapLegacyId('tasks'), { viewId: 'jobs', params: {} });

  // And it reaches the DOM as a real nav button.
  const root = document.createElement('div');
  const shell = MemdaShell.create({ root, api: {}, views, initialView: 'chat', mapView: MemdaShell.mapLegacyId });
  assert.ok(root.querySelector('[data-memda-view="jobs"]'), 'the Jobs nav button exists');
});

// ── Connections replaces the legacy MCP tab ────────────────────────

test('the Connections surface is the native view module, not the legacy MCP tab', () => {
  const { api } = loadMemdaTeardownHarness();
  const views = api.buildViews();
  assert.deepEqual(views.map((v) => v.id),
    ['chat', 'inbox', 'jobs', 'skills', 'memory', 'connections', 'system']);
  const connections = views.find((v) => v.id === 'connections');
  assert.equal(connections, MemdaConnectionsView, 'it is the native view module, not a legacy view wrapper');
  assert.equal(connections.id, 'connections');
  assert.equal(connections.title, 'Connections');
  assert.equal(typeof connections.mount, 'function');
  assert.equal(connections.mount.length, 2, 'mount(container, ctx)');
  assert.equal(connections.onUnmount, undefined, 'the legacy MCP poller teardown is gone, not carried over');
  // The legacy `mcp` id still lands on the Connections surface.
  assert.deepEqual(MemdaShell.mapLegacyId('mcp'), { viewId: 'connections', params: {} });

  // And it reaches the DOM as a real nav button.
  const root = document.createElement('div');
  const shell = MemdaShell.create({ root, api: {}, views, initialView: 'chat', mapView: MemdaShell.mapLegacyId });
  assert.ok(root.querySelector('[data-memda-view="connections"]'), 'the Connections nav button exists');
});

// ── Skills is a native view ──────────────────────────────────

test('the Skills surface is the native view module, not the legacy adapter', () => {
  const { api } = loadMemdaTeardownHarness();
  const views = api.buildViews();
  assert.deepEqual(views.map((v) => v.id),
    ['chat', 'inbox', 'jobs', 'skills', 'memory', 'connections', 'system']);
  const skills = views[3];
  assert.equal(skills, MemdaSkillsView, 'it is the native view module, not a legacy view wrapper');
  assert.equal(skills.id, 'skills');
  assert.equal(skills.title, 'Skills');
  assert.equal(typeof skills.mount, 'function');
  assert.equal(skills.mount.length, 2, 'mount(container, ctx)');
  // The legacy id still lands on the Skills surface.
  assert.deepEqual(MemdaShell.mapLegacyId('skills'), { viewId: 'skills', params: {} });

  // And it reaches the DOM as a real nav button.
  const root = document.createElement('div');
  const shell = MemdaShell.create({ root, api: {}, views, initialView: 'chat', mapView: MemdaShell.mapLegacyId });
  assert.ok(root.querySelector('[data-memda-view="skills"]'), 'the Skills nav button exists');
});

test('the list renders name, schedule words, next run (+ absolute title), status and paused badge', async () => {
  const api = jobsApi(() => ({
    jobs: [
      job({ id: 'job_a', name: 'Morning briefing', trigger_spec: 'daily at 07:00', next_run_at_ms: Date.now() + 30 * 60 * 1000 }),
      job({
        id: 'job_b', name: 'Disk sweep', trigger_kind: 'interval', trigger_spec: 'every 30m',
        enabled: 0, paused_reason: 'auto_disabled', consecutive_failures: 3,
        last_run: { id: 'run_1', job_id: 'job_b', status: 'failed', trigger: 'schedule', started_at_ms: Date.now() - 60000, duration_ms: 1200, error_class: 'skill_missing' },
      }),
    ],
  }));
  const { container } = mountJobs(api);
  await flush();

  assert.equal(api.calls[0].method, 'GET');
  assert.equal(api.calls[0].path, '/jobs');
  assert.ok('signal' in api.calls[0].opts, 'the list request is abortable through ctx.signal');

  const rows = jobRows(container);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.md-jobs-name').textContent, 'Morning briefing');
  assert.equal(rows[0].querySelector('.md-jobs-schedule').textContent, 'daily at 07:00');
  assert.match(rows[0].querySelector('.md-jobs-next').textContent, /^in \d+m$/);
  assert.ok(rows[0].querySelector('.md-jobs-next').title.length > 0, 'the absolute time is the title');
  assert.equal(rows[0].querySelector('.md-jobs-status').textContent, 'never run');

  assert.equal(rows[1].querySelector('.md-jobs-schedule').textContent, 'every 30m');
  assert.equal(rows[1].querySelector('.md-jobs-status').textContent, 'failed · skill_missing',
    'a failed run shows its error_class');
  assert.equal(rows[1].querySelector('.md-jobs-status').dataset.status, 'failed');
  const badge = rows[1].querySelector('.md-jobs-paused');
  assert.equal(badge.textContent, 'Auto-paused after 3 failures');
  assert.equal(badge.dataset.reason, 'auto_disabled');

  assert.equal(container.querySelector('.md-jobs-empty').hidden, true, 'jobs are present');

  // A `once` job shows the local date-time, not the raw ISO instant.
  const iso = '2026-11-01T09:30:00.000Z';
  const onceApi = jobsApi(() => ({ jobs: [job({ id: 'job_c', trigger_kind: 'once', trigger_spec: iso })] }));
  const once = mountJobs(onceApi);
  await flush();
  const onceSchedule = once.container.querySelector('.md-jobs-schedule').textContent;
  assert.equal(onceSchedule, new Date(Date.parse(iso)).toLocaleString());
});

test('the empty list says "No jobs yet."', async () => {
  const api = jobsApi(() => ({ jobs: [] }));
  const { container } = mountJobs(api);
  await flush();
  assert.equal(jobRows(container).length, 0);
  assert.equal(container.querySelector('.md-jobs-empty').hidden, false);
  assert.equal(container.querySelector('.md-jobs-empty').textContent, 'No jobs yet.');
});

test('the enable toggle PATCHes {enabled} and is disabled while the write is in flight', async () => {
  const gate = deferredJob();
  const api = {
    calls: [],
    get() { return Promise.resolve({ jobs: [job({ id: 'job_a', enabled: 1 })], runs: [] }); },
    patch(apiPath, body, opts) { this.calls.push({ method: 'PATCH', path: apiPath, body, opts }); return gate.promise; },
  };
  const { container } = mountJobs(api);
  await flush();

  const row = jobRows(container)[0];
  const toggle = row.querySelectorAll('.md-jobs-toggle')[0];
  assert.equal(toggle.textContent, 'Enabled');
  toggle.onclick();
  assert.equal(toggle.disabled, true, 'the control is disabled while the PATCH is in flight');
  const patch = api.calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.path, '/jobs/job_a');
  assert.deepEqual(patch.body, { enabled: false }, 'the toggle flips the current value');
  assert.ok('signal' in patch.opts);

  gate.resolve(job({ id: 'job_a', enabled: 0, paused_reason: 'user' }));
  await flush();
  await flush();

  const next = jobRows(container)[0];
  assert.equal(next.dataset.enabled, '0');
  assert.equal(next.querySelectorAll('.md-jobs-toggle')[0].textContent, 'Paused');
  assert.equal(next.querySelector('.md-jobs-paused').textContent, 'Paused by you');
  assert.equal(jobRows(container).length, 1, 'the row is replaced in place, not duplicated');
});

test('a rejected toggle re-enables the control and shows an inline row error', async () => {
  const api = {
    calls: [],
    get() { return Promise.resolve({ jobs: [job({ id: 'job_a' })], runs: [] }); },
    patch(apiPath, body, opts) { this.calls.push({ method: 'PATCH', path: apiPath, body, opts }); return Promise.reject(new Error('offline')); },
  };
  const { container } = mountJobs(api);
  await flush();

  const row = jobRows(container)[0];
  const toggle = row.querySelectorAll('.md-jobs-toggle')[0];
  toggle.onclick();
  await flush();
  await flush();

  assert.equal(toggle.disabled, false, 'the control comes back on failure');
  const note = row.querySelector('.md-jobs-row-error');
  assert.ok(note, 'the failure is visible, not swallowed');
  assert.equal(note.hidden, false);
});

test('Run now POSTs and reports "Started" (202) or "Deferred, retry in Ns" (200)', async () => {
  let answer = { started: true, run_id: 'run_x' };
  const api = {
    calls: [],
    get() { return Promise.resolve({ jobs: [job({ id: 'job_a' })], runs: [] }); },
    post(apiPath, body, opts) { this.calls.push({ method: 'POST', path: apiPath, body, opts }); return Promise.resolve(answer); },
  };
  const { container } = mountJobs(api);
  await flush();

  const row = jobRows(container)[0];
  const runBtn = row.querySelectorAll('.md-jobs-run')[0];
  const note = row.querySelectorAll('.md-jobs-run-note')[0];
  assert.equal(note.hidden, true, 'no note before the click');

  runBtn.onclick();
  assert.equal(runBtn.disabled, true, 'the button is disabled while the POST is in flight');
  await flush();
  await flush();

  const post = api.calls.find((c) => c.method === 'POST');
  assert.equal(post.path, '/jobs/job_a/run');
  assert.deepEqual(post.body, {});
  assert.ok('signal' in post.opts);
  assert.equal(runBtn.disabled, false);
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'Started');

  answer = { deferred: true, retry_after_ms: 5000, run_id: 'run_y' };
  runBtn.onclick();
  await flush();
  await flush();
  assert.equal(note.textContent, 'Deferred, retry in 5s');
});

test('expanding a row loads the last 20 runs with status, trigger, started and duration', async () => {
  const api = jobsApi((method, apiPath) => {
    if (apiPath.indexOf('/runs') !== -1) {
      return {
        runs: [
          { id: 'run_1', job_id: 'job_a', status: 'succeeded', trigger: 'run_now', started_at_ms: Date.now() - 120000, finished_at_ms: Date.now() - 118000, duration_ms: 2000, error_class: null, result_text: null },
          { id: 'run_2', job_id: 'job_a', status: 'timed_out', trigger: 'schedule', started_at_ms: Date.now() - 60000, finished_at_ms: Date.now() - 30000, duration_ms: 30000, error_class: 'timeout', result_text: null },
        ],
      };
    }
    return { jobs: [job({ id: 'job_a' })] };
  });
  const { container } = mountJobs(api);
  await flush();

  const row = jobRows(container)[0];
  const runs = row.querySelector('.md-jobs-runs');
  assert.equal(runs.hidden, true, 'the run history starts collapsed');
  row.querySelectorAll('.md-jobs-expand')[0].onclick();
  assert.equal(runs.hidden, false);
  await flush();

  const runsCall = api.calls.find((c) => c.path.indexOf('/runs') !== -1);
  assert.equal(runsCall.path, '/jobs/job_a/runs?limit=20', 'the last 20 runs, exactly as the route caps them');
  const runRows = runs.querySelectorAll('.md-jobs-run');
  assert.equal(runRows.length, 2);
  assert.equal(runRows[0].querySelector('.md-jobs-run-status').textContent, 'succeeded');
  assert.equal(runRows[0].querySelector('.md-jobs-run-trigger').textContent, 'run_now');
  assert.ok(runRows[0].querySelector('.md-jobs-run-started').textContent.length > 0, 'started time is absolute');
  assert.equal(runRows[0].querySelector('.md-jobs-run-duration').textContent, 'took 2 s');
  assert.equal(runRows[1].querySelector('.md-jobs-run-status').textContent, 'timed_out · timeout',
    'a failed run carries its error_class');

  // Collapsing and re-expanding re-reads the history (it is a live list).
  row.querySelectorAll('.md-jobs-expand')[0].onclick();
  assert.equal(runs.hidden, true);
  row.querySelectorAll('.md-jobs-expand')[0].onclick();
  await flush();
  assert.equal(api.calls.filter((c) => c.path.indexOf('/runs') !== -1).length, 2);
});

test('"Show error" loads the run artifact on demand; a 404 says "No artifact (pruned)"', async () => {
  let artifactAnswer = Promise.resolve({ text: 'Traceback: skill not found' });
  const api = {
    calls: [],
    get(apiPath, opts) {
      this.calls.push({ method: 'GET', path: apiPath, opts });
      if (apiPath.indexOf('/artifact') !== -1) return artifactAnswer;
      if (apiPath.indexOf('/runs') !== -1) {
        return Promise.resolve({
          runs: [{ id: 'run_1', job_id: 'job_a', status: 'failed', trigger: 'schedule', started_at_ms: Date.now(), duration_ms: 10, error_class: 'skill_missing' }],
        });
      }
      return Promise.resolve({ jobs: [job({ id: 'job_a' })] });
    },
  };
  const { container } = mountJobs(api);
  await flush();

  const runs = jobRows(container)[0].querySelector('.md-jobs-runs');
  jobRows(container)[0].querySelectorAll('.md-jobs-expand')[0].onclick();
  await flush();

  const runRow = runs.querySelectorAll('.md-jobs-run')[0];
  const showBtn = runRow.querySelectorAll('.md-jobs-run-error-btn')[0];
  assert.equal(showBtn.textContent, 'Show error');
  assert.equal(runRow.querySelector('.md-jobs-run-artifact').hidden, true, 'the artifact is fetched only on demand');
  assert.equal(api.calls.filter((c) => c.path.indexOf('/artifact') !== -1).length, 0);

  showBtn.onclick();
  assert.equal(showBtn.disabled, true, 'the button is disabled while the artifact loads');
  await flush();
  await flush();

  const artifactCall = api.calls.find((c) => c.path.indexOf('/artifact') !== -1);
  assert.equal(artifactCall.path, '/jobs/job_a/runs/run_1/artifact');
  const pre = runRow.querySelector('.md-jobs-run-artifact');
  assert.equal(pre.tagName, 'pre');
  assert.equal(pre.hidden, false);
  assert.equal(pre.textContent, 'Traceback: skill not found');
  assert.equal(showBtn.textContent, 'Hide error');

  // A pruned artifact is a 404, and the view says so instead of a generic error.
  const notFound = new Error('not found');
  notFound.status = 404;
  artifactAnswer = Promise.reject(notFound);
  showBtn.onclick(); // hide
  showBtn.onclick(); // re-fetch → 404
  await flush();
  await flush();
  assert.equal(pre.hidden, false);
  assert.equal(pre.textContent, 'No artifact (pruned)');
});

test('a succeeded run shows result_text collapsed to 3 lines with a Show all toggle', async () => {
  const result = ['line one', 'line two', 'line three', 'line four'].join('\n');
  const api = jobsApi((method, apiPath) => {
    if (apiPath.indexOf('/runs') !== -1) {
      return { runs: [{ id: 'run_1', job_id: 'job_a', status: 'succeeded', trigger: 'schedule', started_at_ms: Date.now(), duration_ms: 5, result_text: result }] };
    }
    return { jobs: [job({ id: 'job_a' })] };
  });
  const { container } = mountJobs(api);
  await flush();

  const runs = jobRows(container)[0].querySelector('.md-jobs-runs');
  jobRows(container)[0].querySelectorAll('.md-jobs-expand')[0].onclick();
  await flush();

  const runRow = runs.querySelectorAll('.md-jobs-run')[0];
  const preview = runRow.querySelector('.md-jobs-run-result');
  assert.equal(preview.textContent, 'line one\nline two\nline three', 'collapsed to 3 lines');
  assert.equal(runRow.querySelector('.md-jobs-run-more').textContent, 'Show all');

  runRow.querySelector('.md-jobs-run-more').onclick();
  assert.equal(runRow.querySelector('.md-jobs-run-result').textContent, result, 'the full result is revealed');
  runRow.querySelector('.md-jobs-run-more').onclick();
  assert.equal(runRow.querySelector('.md-jobs-run-result').textContent, 'line one\nline two\nline three');
});

test('Delete is behind an in-view confirm row and DELETEs only on confirm', async () => {
  const api = jobsApi((method, apiPath) => {
    if (method === 'DELETE') return {};
    return { jobs: [job({ id: 'job_a' }), job({ id: 'job_b', name: 'Second' })] };
  });
  const { container } = mountJobs(api);
  await flush();

  const row = jobRows(container)[0];
  const confirm = row.querySelector('.md-jobs-confirm');
  assert.equal(confirm.hidden, true, 'the confirm row starts hidden — window.confirm is never used');
  row.querySelectorAll('.md-jobs-delete')[0].onclick();
  assert.equal(confirm.hidden, false);
  assert.equal(api.calls.filter((c) => c.method === 'DELETE').length, 0, 'asking is not deleting');

  row.querySelectorAll('.md-jobs-confirm-no')[0].onclick();
  assert.equal(confirm.hidden, true);
  assert.equal(api.calls.filter((c) => c.method === 'DELETE').length, 0);

  row.querySelectorAll('.md-jobs-delete')[0].onclick();
  assert.equal(confirm.hidden, false);
  row.querySelectorAll('.md-jobs-confirm-yes')[0].onclick();
  await flush();
  await flush();

  const del = api.calls.find((c) => c.method === 'DELETE');
  assert.equal(del.path, '/jobs/job_a');
  assert.equal(jobRows(container).length, 1, 'the row left the list');
  assert.equal(jobRows(container)[0].querySelector('.md-jobs-name').textContent, 'Second');
});

test('the create form posts the right body for prompt/calendar, skill/interval and once', async () => {
  const created = [];
  const api = {
    calls: [],
    get() { return Promise.resolve({ jobs: [] }); },
    post(apiPath, body, opts) { this.calls.push({ method: 'POST', path: apiPath, body, opts }); created.push(body); return Promise.resolve(job({ id: 'job_new' })); },
  };
  const { container } = mountJobs(api);
  await flush();

  const form = container.querySelector('.md-jobs-form');
  assert.equal(form.hidden, true, 'the form starts hidden behind "New job"');
  container.querySelectorAll('.md-jobs-new')[0].onclick();
  assert.equal(form.hidden, false);
  assert.equal(container.querySelector('.md-jobs-form-schedule').placeholder,
    'daily at 07:00 · every 30m · weekly on monday at 08:00');

  // 1. prompt + Recurring calendar spec (" at " ⇒ the server validates it as calendar).
  container.querySelector('.md-jobs-form-name').value = 'Briefing';
  container.querySelector('.md-jobs-form-prompt').value = 'Summarize my day';
  container.querySelector('.md-jobs-form-schedule').value = 'daily at 07:00';
  container.querySelector('.md-jobs-form-connection').value = 'slack';
  container.querySelectorAll('.md-jobs-form-submit')[0].onclick();
  await flush();
  await flush();
  assert.deepEqual(created[0], {
    name: 'Briefing',
    action_kind: 'prompt',
    delivery: 'inbox',
    prompt: 'Summarize my day',
    trigger_kind: 'calendar',
    trigger_spec: 'daily at 07:00',
    requires_connection: 'slack',
  });

  // 2. skill + interval spec.
  container.querySelectorAll('.md-jobs-new')[0].onclick();
  container.querySelector('.md-jobs-form-name').value = 'Sweep';
  container.querySelector('.md-jobs-form-kind').value = 'skill';
  container.querySelector('.md-jobs-form-skill').value = 'disk-sweep';
  container.querySelector('.md-jobs-form-schedule').value = 'every 30m';
  container.querySelector('.md-jobs-form-delivery').value = 'silent';
  container.querySelector('.md-jobs-form-connection').value = '';
  container.querySelectorAll('.md-jobs-form-submit')[0].onclick();
  await flush();
  await flush();
  assert.deepEqual(created[1], {
    name: 'Sweep',
    action_kind: 'skill',
    delivery: 'silent',
    action_ref: 'disk-sweep',
    trigger_kind: 'interval',
    trigger_spec: 'every 30m',
  });

  // 3. one-time: the datetime-local value becomes an ISO instant.
  container.querySelectorAll('.md-jobs-new')[0].onclick();
  container.querySelector('.md-jobs-form-name').value = 'One shot';
  container.querySelector('.md-jobs-form-trigger').value = 'once';
  container.querySelector('.md-jobs-form-once').value = '2026-11-01T09:30';
  container.querySelectorAll('.md-jobs-form-submit')[0].onclick();
  await flush();
  await flush();
  assert.equal(created[2].trigger_kind, 'once');
  assert.equal(created[2].trigger_spec, new Date('2026-11-01T09:30').toISOString());

  // Each created job joins the list and the form closes.
  assert.equal(jobRows(container).length, 3, 'three creates, three rows');
  assert.equal(container.querySelector('.md-jobs-form').hidden, true);
});

test('a 400 invalid_job renders the server message inline in the form', async () => {
  const rejection = new Error('trigger_spec must look like "daily at HH:MM"');
  rejection.status = 400;
  rejection.error = 'invalid_job';
  const api = {
    calls: [],
    get() { return Promise.resolve({ jobs: [] }); },
    post(apiPath, body, opts) { this.calls.push({ method: 'POST', path: apiPath, body, opts }); return Promise.reject(rejection); },
  };
  const { container } = mountJobs(api);
  await flush();

  container.querySelectorAll('.md-jobs-new')[0].onclick();
  container.querySelector('.md-jobs-form-name').value = 'Broken';
  container.querySelector('.md-jobs-form-schedule').value = 'whenever';
  const submit = container.querySelectorAll('.md-jobs-form-submit')[0];
  submit.onclick();
  await flush();
  await flush();

  const formError = container.querySelector('.md-jobs-form-error');
  assert.equal(formError.hidden, false, 'the message is shown, not swallowed');
  assert.equal(formError.textContent, 'trigger_spec must look like "daily at HH:MM"');
  assert.equal(submit.disabled, false, 'the form is usable again');
  assert.equal(container.querySelector('.md-jobs-form').hidden, false, 'the form stays open so the owner can fix it');
});

test('a list failure renders an inline error and nothing throws to the shell', async () => {
  const api = { get() { return Promise.reject(new Error('jobs store down')); } };
  const { container } = mountJobs(api);
  await flush();

  const viewError = container.querySelector('.md-jobs-error');
  assert.equal(viewError.hidden, false);
  assert.match(viewError.textContent, /jobs store down/);
  assert.equal(jobRows(container).length, 0);
});

test('unmount() drops every in-flight write', async () => {
  const listGate = deferredJob();
  const api = {
    calls: [],
    get(apiPath) { this.calls.push({ method: 'GET', path: apiPath }); return listGate.promise; },
    patch() { return Promise.resolve({}); },
  };
  const { container, handle } = mountJobs(api);
  handle.unmount();
  listGate.resolve({ jobs: [job({ name: 'AFTER-UNMOUNT' })] });
  await flush();
  await flush();
  assert.equal(jobRows(container).length, 0, 'the stale page never painted');
  assert.equal(container.textContent.indexOf('AFTER-UNMOUNT'), -1);

  // A response that lands after ctx.isCurrent() went false is dropped too.
  const api2 = jobsApi(() => ({ jobs: [job({ name: 'STALE' })] }));
  const ctx = jobsCtx(api2);
  const mounted = mountJobs(api2, ctx);
  ctx._setCurrent(false);
  await flush();
  await flush();
  assert.equal(mounted.container.textContent.indexOf('STALE'), -1);
});

test('server data is rendered as text, never as markup (view boundary)', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda/views/jobs.js'), 'utf8');
  for (const forbidden of ['fetch(', 'XMLHttpRequest', 'MD.api', 'window.api', 'innerHTML']) {
    assert.equal(source.includes(forbidden), false, `jobs.js must not use ${forbidden} (view boundary)`);
  }
});

test('a job name carrying HTML stays inert text', async () => {
  const api = jobsApi(() => ({ jobs: [job({ id: 'job_xss', name: '<img src=x onerror=1>' })] }));
  const { container } = mountJobs(api);
  await flush();

  const row = jobRows(container)[0];
  assert.equal(row.querySelector('.md-jobs-name').textContent, '<img src=x onerror=1>');
  const collect = (node, out) => {
    const list = out || [];
    for (const child of node.children || []) { list.push(child); collect(child, list); }
    return list;
  };
  const tags = collect(row).map((n) => n.tagName);
  assert.equal(tags.includes('img'), false, 'no img element was created');
  assert.equal(row.textContent.includes('onerror'), true, 'the payload is inert text');
});

// The Location
// control MOVED out of the desktop panel (public/js/memda.js) into ONE shared
// module, public/js/memda/location.js, which both surfaces build from their own
// transport. This retargets the case that read `MD.renderLocationControl`
// and keeps its intent: token-guarded `weCall` bindings, no inline handlers,
// clear only when a location exists, share refreshes the browser location, clear
// issues DELETE /location.
const MEMDA_LOCATION_JS = fs.readFileSync(path.join(__dirname, '../public/js/memda/location.js'), 'utf8');

function makeLocationApi(respond) {
  const calls = [];
  const call = (method, apiPath, body) => {
    calls.push({ method: method, path: apiPath, body: body });
    return Promise.resolve(respond ? respond(method, apiPath, body) : { data: {} });
  };
  return {
    calls: calls,
    get: (apiPath) => call('GET', apiPath),
    post: (apiPath, body) => call('POST', apiPath, body),
    del: (apiPath) => call('DEL', apiPath),
  };
}

function makeLocationStorage() {
  const store = new Map();
  return {
    store: store,
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
}

// The shim's `window` is the host object location.js reads its platform state
// from; a stub is installed for one test and restored afterwards.
function stubWindowProp(key, value) {
  const had = Object.prototype.hasOwnProperty.call(globalThis.window, key);
  const previous = globalThis.window[key];
  globalThis.window[key] = value;
  return () => {
    if (had) globalThis.window[key] = previous;
    else delete globalThis.window[key];
  };
}

const locationWeCall = (name) => ` data-md-call="${name}"`;
const LOCATION_TTL_MS = 2 * 60 * 60 * 1000;

test('MemdaLocation.renderControl renders weCall bindings for share/clear, never inline handlers', async () => {
  const api = makeLocationApi(() => ({ data: { location: { fresh: true, label: 'Berlin' } } }));
  const location = MemdaLocation.create({ api: api, storage: makeLocationStorage(), confirm: () => true });

  const idle = location.renderControl(locationWeCall);
  assert.match(idle, /data-md-call="_locationShareNow"/);
  assert.doesNotMatch(idle, /_locationClear/, 'nothing to clear without a location');
  assert.doesNotMatch(idle, /onclick=/);
  assert.match(idle, />Location</);

  await location.loadStatus();
  const active = location.renderControl(locationWeCall);
  assert.match(active, /Location on/);
  assert.match(active, /data-md-call="_locationClear"/);
  assert.doesNotMatch(active, /onclick=/);
});

test('shareNow() posts /location through the surface api, clear() deletes it', async () => {
  const api = makeLocationApi(() => ({ data: { location: { fresh: true, label: 'Berlin' } } }));
  const storage = makeLocationStorage();
  const restoreGeolocation = stubWindowProp('navigator', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    geolocation: {
      getCurrentPosition: (onSuccess) => onSuccess({
        coords: { latitude: 52.52, longitude: 13.405, accuracy: 25 },
        timestamp: 1700000000000,
      }),
    },
  });
  const restoreSecure = stubWindowProp('isSecureContext', true);
  try {
    const location = MemdaLocation.create({ api: api, storage: storage, confirm: () => true });

    await location.shareNow();
    assert.deepEqual(api.calls.map((c) => c.method + ' ' + c.path), ['POST /location']);
    assert.equal(api.calls[0].body.lat, 52.52);
    assert.equal(api.calls[0].body.lon, 13.405);
    assert.equal(api.calls[0].body.accuracy_m, 25);
    assert.equal(api.calls[0].body.source, 'mobile_geolocation');
    assert.equal(api.calls[0].body.precision, 'coarse');
    assert.equal(api.calls[0].body.ttl_ms, LOCATION_TTL_MS);
    assert.equal(storage.store.get('memda.location.enabled'), '1');
    assert.match(location.renderControl(locationWeCall), /Location on/);

    await location.clear();
    assert.deepEqual(api.calls.map((c) => c.method + ' ' + c.path), ['POST /location', 'DEL /location']);
    assert.equal(storage.store.has('memda.location.enabled'), false);
    assert.doesNotMatch(location.renderControl(locationWeCall), /_locationClear/);
  } finally {
    restoreGeolocation();
    restoreSecure();
  }
});

test('with no browser geolocation, shareNow() falls back to /location/infer and shows the place', async () => {
  const api = makeLocationApi((method, apiPath) => (apiPath === '/location/infer'
    ? { data: { location: { fresh: true, label: 'Ashburn' } } }
    : { data: {} }));
  // A host with no `navigator.geolocation` at all (and not a secure context).
  const restoreNavigator = stubWindowProp('navigator', { userAgent: 'Mozilla/5.0' });
  try {
    const location = MemdaLocation.create({ api: api, storage: makeLocationStorage(), confirm: () => true });

    await location.shareNow();
    assert.deepEqual(api.calls.map((c) => c.method + ' ' + c.path), ['POST /location/infer']);
    const control = location.renderControl(locationWeCall);
    assert.match(control, /Location on/, 'the control shows the inferred place');
    assert.match(control, /data-md-call="_locationClear"/);
  } finally {
    restoreNavigator();
  }
});

test('the panel exports are gone and the conversation reads the mount option', () => {
  for (const name of ['renderLocationControl', '_shareLocationNow', '_clearLocation', '_prepareLocationForMessage']) {
    assert.equal(MEMDA_JS.includes(name), false, 'memda.js must not carry ' + name + ' any more');
    assert.equal(MEMDA_LOCATION_JS.includes(name), false, 'location.js must not re-export ' + name);
  }
  const conversation = fs.readFileSync(path.join(__dirname, '../public/js/memda/chat-conversation.js'), 'utf8');
  assert.match(conversation, /ctx\.location/, 'the conversation reads the location instance from its mount options');
  assert.match(conversation, /location\.renderControl\(weCall\)/, 'the conversation renders the shared control');
  assert.doesNotMatch(conversation, /hook\('renderLocationControl'\)/);
  const shell = fs.readFileSync(path.join(__dirname, '../public/js/memda/shell.js'), 'utf8');
  assert.match(shell, /mod\.create\(\{ api: api \}\)/, 'the shell creates the instance from its own api');
  const session = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  assert.doesNotMatch(session, /MD\._prepareLocationForMessage/, 'memda-session must not read the panel global');
  assert.match(session, /window\.MemdaShell/, 'the terminal prompt path reads the shell\'s published instance');
});
