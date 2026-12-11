'use strict';

// Desktop/phone SURFACE PARITY for the Memda panel.
//
// The phone's MEMDA tab and the desktop Memda panel are now the same product
// surface: one shell (public/js/memda/shell.js) mounting one view list
// (`MemdaShell.defaultViews`), over an api object that differs only in its
// TRANSPORT (desktop fetch/SSE vs the phone's private api + relay outbox).
// This file pins that:
//
//   1. both call sites build the view list from `MemdaShell.defaultViews` — a
//      view added on one surface can never be missing on the other;
//   2. both shipped pages load every module that list needs;
//   3. mounting each of the seven views over the SAME fixture transport with
//      `surface:'desktop'` and with `surface:'phone'` renders the same DOM —
//      same `[data-memda-action]` set, same structure, same text;
//   4. the shared modules carry no `surface ===` branch (a difference
//      between the surfaces is a CSS/layout difference, not a code fork);
//   5. the phone's deleted Memda singleton chat has not come back.
//
// The conversation pane inside the Chat view is mounted through a stand-in
// renderer (as tests/memda-chat-view.test.js does): the real module
// (public/js/memda/chat-conversation.js) needs a parsed-DOM document the
// minimal shim does not provide. Claim 4 covers that module's source, and
// tests/memda-chat-conversation.test.js drives the real one directly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readLogicalSource } = require('./helpers/source-slice.js');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaShell = require('../public/js/memda/shell.js');
const MemdaTransport = require('../public/js/memda/transport.js');
const MemdaLocation = require('../public/js/memda/location.js');
const MemdaChatView = require('../public/js/memda/views/chat.js');
const MemdaInboxView = require('../public/js/memda/views/inbox.js');
const MemdaJobsView = require('../public/js/memda/views/jobs.js');
const MemdaSkillsView = require('../public/js/memda/views/skills.js');
const MemdaMemoryView = require('../public/js/memda/views/memory.js');
const MemdaConnectionsView = require('../public/js/memda/views/connections.js');
const MemdaSystemView = require('../public/js/memda/views/system.js');

function readSource(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

const MEMDA_JS = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'memda.js'));
const M_APP_JS = readSource('public/m/app.js');
const SHELL_JS = readSource('public/js/memda/shell.js');
const M_INDEX_HTML = readSource('public/m/index.html');
const INDEX_HTML = readSource('public/index.html');
const SHARED_MODULE_SOURCES = {
  'shell.js': SHELL_JS,
  'chat-conversation.js': readSource('public/js/memda/chat-conversation.js'),
  'views/chat.js': readSource('public/js/memda/views/chat.js'),
  'views/inbox.js': readSource('public/js/memda/views/inbox.js'),
  'views/jobs.js': readSource('public/js/memda/views/jobs.js'),
  'views/skills.js': readSource('public/js/memda/views/skills.js'),
  'views/memory.js': readSource('public/js/memda/views/memory.js'),
  'views/connections.js': readSource('public/js/memda/views/connections.js'),
  'views/system.js': readSource('public/js/memda/views/system.js'),
};

// The seven native views, in nav order. `file` is the script both pages must
// load for the global to exist.
const VIEWS = [
  { global: 'MemdaChatView', id: 'chat', file: 'js/memda/views/chat.js', module: MemdaChatView },
  { global: 'MemdaInboxView', id: 'inbox', file: 'js/memda/views/inbox.js', module: MemdaInboxView },
  { global: 'MemdaJobsView', id: 'jobs', file: 'js/memda/views/jobs.js', module: MemdaJobsView },
  { global: 'MemdaSkillsView', id: 'skills', file: 'js/memda/views/skills.js', module: MemdaSkillsView },
  { global: 'MemdaMemoryView', id: 'memory', file: 'js/memda/views/memory.js', module: MemdaMemoryView },
  { global: 'MemdaConnectionsView', id: 'connections', file: 'js/memda/views/connections.js', module: MemdaConnectionsView },
  { global: 'MemdaSystemView', id: 'system', file: 'js/memda/views/system.js', module: MemdaSystemView },
];
const VIEW_MODULES = VIEWS.map((v) => v.module);

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Comment-stripped lines, so a prose mention of the forbidden pattern (both
// chat-conversation.js and views/chat.js explain WHY there is no such branch)
// does not read as a branch. Good enough for a "does this pattern exist in
// executable code" check on files we own.
function codeLines(src) {
  return String(src || '').split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .filter((line) => {
      const t = line.trim();
      return t && t.indexOf('*') !== 0 && t.indexOf('/*') !== 0;
    });
}

async function settle(rounds) {
  for (let i = 0; i < (rounds || 8); i += 1) await flush();
}

// ── Fixture transport ───────────────────────────────────────────────────────
// ONE fixture implementation, mounted under both surfaces. It answers from a
// fixed table, so any DOM difference between the two mounts comes from the
// surface and not from the data. Each mount gets its own instance because each
// shell aborts its own in-flight requests on unmount, and both must be able to
// complete deterministically.
function fixturePayload(method, apiPath) {
  if (method !== 'GET') return { ok: true };
  const p = String(apiPath || '');
  if (p.indexOf('/chat/threads') === 0) {
    return {
      threads: [
        { id: 'default', title: 'Home', kind: 'home', pinned: 0, archived: false, created_at_ms: 1000, updated_at_ms: 5000 },
        { id: 'chat-1', title: 'Chat one', kind: 'chat', pinned: 0, archived: false, created_at_ms: 1000, updated_at_ms: 4000 },
      ],
    };
  }
  if (p.indexOf('/inbox/summary') === 0) return { open: 1, done: 0 };
  if (p.indexOf('/inbox') === 0) {
    return { items: [{ id: 'i1', kind: 'approval', title: 'Approve a thing', state: 'open', created_at_ms: 3000 }], next_before: null };
  }
  if (p.indexOf('/jobs') === 0) {
    return { jobs: [{ id: 'j1', name: 'Nightly', enabled: true, schedule: '0 3 * * *', updated_at_ms: 3000, last_run: null }] };
  }
  if (p.indexOf('/skills') === 0) {
    return { data: [{ id: 's1', name: 'skill-one', enabled: true, description: 'One skill', updated_at_ms: 3000 }] };
  }
  if (p.indexOf('/connections') === 0) {
    return { connections: [{ kind: 'slack', label: 'Slack', status: 'ok' }], mcp_gateway: { servers: [] } };
  }
  if (p.indexOf('/policies') === 0) return { policies: [] };
  if (p.indexOf('/knowledge') === 0) return { data: [] };
  if (p.indexOf('/memory/conflicts') === 0) return { data: [] };
  if (p.indexOf('/entities') === 0 || p.indexOf('/people') === 0 || p.indexOf('/personas') === 0) return { data: [] };
  if (p.indexOf('/status') === 0) return { data: { stats: {} }, stats: {} };
  if (p.indexOf('/system') === 0) return { data: {} };
  if (p.indexOf('/mcp/usage') === 0) return { data: [] };
  return {};
}

function makeFixtureApi() {
  const calls = [];
  const respond = (method, apiPath) => {
    calls.push({ method: method, path: apiPath });
    return Promise.resolve(fixturePayload(method, apiPath));
  };
  return {
    calls,
    get(apiPath) { return respond('GET', apiPath); },
    post(apiPath) { return respond('POST', apiPath); },
    put(apiPath) { return respond('PUT', apiPath); },
    patch(apiPath) { return respond('PATCH', apiPath); },
    del(apiPath) { return respond('DEL', apiPath); },
  };
}

// Stand-in for the shared conversation module . Both surfaces mount it
// through the identical entry (mount(pane, ctx, threadId)), so it cannot
// introduce a surface difference — it exists so the Chat view reaches its
// selected-thread state instead of the "renderer is not loaded" fallback.
function installRendererStandIn() {
  globalThis.MemdaChatConversation = {
    mount(pane, ctx, threadId) {
      const row = document.createElement('div');
      row.className = 'memda-chat-container';
      const thread = document.createElement('div');
      thread.className = 'md-chat-thread';
      thread.textContent = threadId;
      row.appendChild(thread);
      // The real conversation renders the Location control from its
      // mount option (`ctx.location`, the shell's per-surface instance); the
      // stand-in renders the same string so the parity comparison covers it.
      const location = ctx && ctx.location;
      const control = document.createElement('div');
      control.className = 'md-location-control';
      control.textContent = location ? location.renderControl((name) => ' data-md-call="' + name + '"') : '';
      row.appendChild(control);
      const send = document.createElement('button');
      send.type = 'button';
      send.className = 'md-chat-send';
      send.textContent = 'Send';
      send.dataset.memdaChatAction = 'send';
      row.appendChild(send);
      pane.appendChild(row);
      return { unmount() { row.remove(); } };
    },
  };
}

async function mountView(surface, viewId, api) {
  const transport = api || makeFixtureApi();
  const root = document.createElement('div');
  const shell = MemdaShell.create({
    root: root,
    api: transport,
    surface: surface,
    views: VIEW_MODULES,
    initialView: viewId,
  });
  await settle();
  return { root: root, shell: shell, api: transport };
}

// The desktop transport's `get/post/…` are `fetch` calls; the phone transport's
// are private-api `request(path, opts)` calls. Both are pointed at the SAME
// fixture table, so a difference in what they render can only come from the
// transport.
function installFakeFetch() {
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const raw = String(url || '');
    const at = raw.indexOf('/api/memda');
    const apiPath = at >= 0 ? raw.slice(at + '/api/memda'.length) : raw;
    const method = String((init && init.method) || 'GET').toUpperCase();
    calls.push({ method: method, path: apiPath });
    const payload = fixturePayload(method, apiPath);
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () => Promise.resolve(payload),
      text: () => Promise.resolve(JSON.stringify(payload)),
    });
  };
  return { calls: calls, restore() { globalThis.fetch = previous; } };
}

function makeFakePrivateApi() {
  const calls = [];
  return {
    calls: calls,
    request(fullPath, options) {
      // The phone transport prefixes '/api/memda' itself; the fixture table is
      // keyed on the api path (the same string the desktop transport ends up
      // fetching), so compare like with like.
      const apiPath = String(fullPath || '').replace(/^\/api\/memda/, '');
      const method = String((options && options.method) || 'GET').toUpperCase();
      calls.push({ method: method, path: apiPath });
      return Promise.resolve(fixturePayload(method, apiPath));
    },
  };
}

function requestPaths(calls) {
  return Array.from(new Set(calls.map((c) => c.method + ' ' + c.path))).sort();
}

// `[data-memda-action]` values, in document order (shim querySelectorAll walks
// children depth-first, which is document order for our append-only renderers).
function memdaActions(root) {
  return root.querySelectorAll('[data-memda-action]').map((n) => n.dataset.memdaAction || n.getAttribute('data-memda-action'));
}

function memdaViews(root) {
  return root.querySelectorAll('[data-memda-view]').map((n) => n.dataset.memdaView);
}

function bodyOf(root) {
  return root.querySelector('.memda-body');
}

// Relative ages ("5m ago") are computed from Date.now() at render time, so two
// mounts a few ms apart can legitimately differ in a digit. Numbers are masked;
// structure, classes, attributes and words are compared verbatim.
function normalizeDigits(html) {
  return String(html || '').replace(/\d+/g, '#');
}

test('BOTH surfaces build their view list from MemdaShell.defaultViews', () => {
  // The desktop panel and the phone tab each make exactly this call.
  assert.match(MEMDA_JS, /window\.MemdaShell\.defaultViews\(window\)/,
    'memda.js must build its view list from MemdaShell.defaultViews(window)');
  assert.match(M_APP_JS, /window\.MemdaShell\.defaultViews\(window\)/,
    'public/m/app.js must build its view list from MemdaShell.defaultViews(window)');
  // …and neither re-lists the modules by hand: a private list is how the two
  // surfaces drift apart.
  assert.doesNotMatch(M_APP_JS, /\bMemda(Chat|Inbox|Jobs|Skills|Memory|Connections|System)View\b/,
    'the phone must not name the view modules itself — that is the shell list\'s job');
  // The one list is the seven native views, in nav order.
  const stubWindow = { MemdaChatView: 1, MemdaInboxView: 2, MemdaJobsView: 3, MemdaSkillsView: 4, MemdaMemoryView: 5, MemdaConnectionsView: 6, MemdaSystemView: 7 };
  assert.deepEqual(VIEWS.map((v) => v.global), ['MemdaChatView', 'MemdaInboxView', 'MemdaJobsView', 'MemdaSkillsView', 'MemdaMemoryView', 'MemdaConnectionsView', 'MemdaSystemView']);
  assert.deepEqual(MemdaShell.defaultViews(stubWindow), [1, 2, 3, 4, 5, 6, 7],
    'defaultViews resolves VIEW_GLOBALS in order, filtering missing modules only');
  // A script that failed to load degrades the nav; it must never throw.
  assert.deepEqual(MemdaShell.defaultViews({ MemdaChatView: 1 }), [1]);
  assert.deepEqual(MemdaShell.defaultViews({}), []);
});

test('both pages load every module the view list needs', () => {
  const required = ['js/memda/transport.js', 'js/memda/shell.js', 'js/memda/location.js', 'js/memda/chat-conversation.js'].concat(VIEWS.map((v) => v.file));
  for (const file of required) {
    assert.ok(M_INDEX_HTML.indexOf('/' + file) !== -1, 'public/m/index.html is missing ' + file);
    assert.ok(INDEX_HTML.indexOf('/' + file) !== -1, 'public/index.html is missing ' + file);
  }
  // The phone has no /js/memda.js, so the shared modules' helpers
  // (MemdaCore.esc / renderMarkdown) have to come from memda-core.js.
  assert.ok(M_INDEX_HTML.indexOf('/js/memda-core.js') !== -1, 'the phone must load memda-core.js for MemdaCore');
  // The Inbox approval card and the chat permission card are built by the shared
  // AgentUIPrimitives.createApprovalCard. A surface without it renders an approval
  // that cannot be decided — the Node harness has no primitives on EITHER surface,
  // so only this load check catches a page that forgot it.
  for (const [page, html] of [['public/m/index.html', M_INDEX_HTML], ['public/index.html', INDEX_HTML]]) {
    assert.ok(/js\/agent-ui-primitives\.js/.test(html), page + ' must load agent-ui-primitives.js (approval cards)');
    assert.ok(/css\/agent-ui-primitives\.css/.test(html), page + ' must load agent-ui-primitives.css');
  }
});

test('no shared module forks on the surface', () => {
  for (const name of Object.keys(SHARED_MODULE_SOURCES)) {
    for (const line of codeLines(SHARED_MODULE_SOURCES[name])) {
      assert.doesNotMatch(line, /surface\s*[!=]==/, name + ' must not branch on ctx.surface: ' + line.trim());
      assert.doesNotMatch(line, /\bctx\.surface\b\s*[?]/, name + ' must not gate on ctx.surface: ' + line.trim());
    }
  }
  // Responsive markup, by contrast, is ALLOWED — as long as it only picks a CSS
  // class (the phone is narrow, the desktop is wide, and a narrow desktop window
  // takes the same path). A width-gated DOM fork would be the same parity bug
  // wearing a different hat, so pin the one call site we have.
  const narrowUses = codeLines(SHARED_MODULE_SOURCES['views/chat.js'])
    .filter((line) => line.indexOf('isNarrowViewport(') !== -1)
    .filter((line) => line.indexOf('function isNarrowViewport') === -1);
  assert.ok(narrowUses.length >= 1, 'chat.js is expected to have a narrow-viewport call site');
  for (const line of narrowUses) {
    assert.match(line, /className/, 'a narrow viewport may only change the layout class, not the markup: ' + line.trim());
  }
});

test('every view renders identically on desktop and phone over one fixture transport', async () => {
  installRendererStandIn();
  for (const view of VIEWS) {
    const desktop = await mountView('desktop', view.id);
    const phone = await mountView('phone', view.id);
    const label = 'view ' + view.id;

    // The view actually mounted something.
    assert.ok(bodyOf(desktop.root) && bodyOf(desktop.root).children.length >= 1, label + ': desktop body is empty');
    assert.ok(bodyOf(phone.root) && bodyOf(phone.root).children.length >= 1, label + ': phone body is empty');

    // The AC: the same set of [data-memda-action] elements.
    assert.deepEqual(memdaActions(phone.root), memdaActions(desktop.root),
      label + ': [data-memda-action] sets differ between surfaces');
    // Non-vacuous: the shell nav is present, one action per view, and the
    // mounted view is the one asked for.
    assert.deepEqual(memdaActions(desktop.root).slice(0, VIEWS.length + 1), ['nav:menu'].concat(VIEWS.map((v) => 'nav:' + v.id)),
      label + ': the nav must carry the section switcher, then one action per view, in order');
    assert.deepEqual(memdaViews(phone.root), memdaViews(desktop.root), label + ': nav view ids differ between surfaces');

    // Structural + textual parity of the whole mounted subtree.
    assert.equal(normalizeDigits(phone.root.outerHTML), normalizeDigits(desktop.root.outerHTML),
      label + ': the mounted DOM differs between surfaces');

    desktop.shell.destroy();
    phone.shell.destroy();
  }
});

test('the REAL desktop and phone transports render the same DOM over one fake backend', async () => {
  installRendererStandIn();
  const backend = installFakeFetch();
  try {
    for (const view of VIEWS) {
      const label = 'view ' + view.id;
      const privateApi = makeFakePrivateApi();
      const mark = backend.calls.length;
      const desktop = await mountView('desktop', view.id, MemdaTransport.desktop({ base: '' }));
      const desktopCalls = backend.calls.slice(mark);
      const phone = await mountView('phone', view.id, MemdaTransport.phone(privateApi, {
        relaySend: () => Promise.resolve({}),
        pollMs: 5,
        replyTimeoutMs: 50,
      }));

      assert.deepEqual(memdaActions(phone.root), memdaActions(desktop.root),
        label + ': [data-memda-action] sets differ between the two transports');
      assert.equal(normalizeDigits(phone.root.outerHTML), normalizeDigits(desktop.root.outerHTML),
        label + ': the DOM differs between the two transports');
      assert.deepEqual(requestPaths(privateApi.calls), requestPaths(desktopCalls),
        label + ': the two transports must issue the same requests');
      assert.ok(desktopCalls.length >= 1, label + ': the desktop mount issued no request at all');

      desktop.shell.destroy();
      phone.shell.destroy();
    }
  } finally {
    backend.restore();
  }
});

test('the phone mount is the shared shell over the phone transport, not a second chat', async () => {
  // The phone tab mounts the shell with surface:'phone' and the phone transport,
  // wired to the durable relay outbox.
  assert.match(M_APP_JS, /surface:\s*'phone'/, 'the phone tab must mount the shell with surface:"phone"');
  assert.match(M_APP_JS, /MemdaTransport\.phone\(/, 'the phone tab must mount the phone transport');
  assert.match(M_APP_JS, /relaySend/, 'the phone transport must be wired to the durable relay outbox');
  assert.match(M_APP_JS, /mountMemdaShell\(|MemdaShell\.create\(/, 'the phone tab must mount the shared shell');
  // And the old singleton chat (the 8084-era session-card UI) is gone.
  assert.doesNotMatch(M_APP_JS, /MEMDA_SINGLETON_CHAT_ID|isMemdaSingletonChat|_sendRemoteDefaultMemdaChatMessage|renderMemdaShell|memdaContextHtml/,
    'the phone must not carry a second, private Memda chat implementation');
});

// The Location control is ONE shared module
// (public/js/memda/location.js). The shell builds the instance from the
// surface's own transport and passes it to the chat view in its mount options;
// the conversation renders it in the composer. So the phone mount renders the
// same control as the desktop — and a phone share goes out over the PHONE
// transport (the private API), never `fetch`.
test('both surfaces render the same Location control, each over its own transport', async () => {
  installRendererStandIn();
  const backend = installFakeFetch();
  try {
    const privateApi = makeFakePrivateApi();
    const desktop = await mountView('desktop', 'chat', MemdaTransport.desktop({ base: '' }));
    const phone = await mountView('phone', 'chat', MemdaTransport.phone(privateApi, {
      relaySend: () => Promise.resolve({}),
      pollMs: 5,
      replyTimeoutMs: 50,
    }));

    const controlOf = (root) => root.querySelectorAll('.md-location-control')[0];
    const desktopControl = controlOf(desktop.root);
    const phoneControl = controlOf(phone.root);
    assert.ok(desktopControl, 'the desktop mount renders the Location control');
    assert.ok(phoneControl, 'the phone mount renders the Location control');
    assert.equal(phoneControl.textContent, desktopControl.textContent,
      'the two surfaces must render the same Location control');
    assert.match(desktopControl.textContent, /data-md-call="_locationShareNow"/);
    assert.doesNotMatch(desktopControl.textContent, /onclick=/);

    // Both shells own the instance for their surface…
    assert.ok(desktop.shell.location, 'the desktop shell owns a location instance');
    assert.ok(phone.shell.location, 'the phone shell owns a location instance');
    assert.equal(MemdaShell.location, phone.shell.location,
      'the shell publishes the instance in ONE named place (MemdaShell.location)');

    // …and the phone's share action leaves through the phone transport. This
    // host has no navigator.geolocation, so the module takes the same
    // /location/infer fallback the message preflight uses.
    const postsBefore = backend.calls.filter((c) => c.method === 'POST').length;
    await phone.shell.location.shareNow();
    assert.deepEqual(privateApi.calls.filter((c) => c.method === 'POST').map((c) => c.path), ['/location/infer'],
      'the phone share must go through the private API');
    assert.equal(backend.calls.filter((c) => c.method === 'POST').length, postsBefore,
      'the phone must not reach the backend through fetch');

    desktop.shell.destroy();
    phone.shell.destroy();
  } finally {
    backend.restore();
  }
});
