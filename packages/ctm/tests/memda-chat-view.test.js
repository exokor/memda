'use strict';

// The native Chat
// view (public/js/memda/views/chat.js) owns the THREAD list — Home first, then
// pinned, then updated_at_ms desc, archived behind the toggle — plus the
// selected-thread header. The conversation itself is the shared module
// reached through the single entry MemdaChatConversation.mount(pane, ctx,
// threadId): this view never renders a message.
//
// The view is driven through the DOM shim and a fake ctx.api that records every
// call. The conversation renderer is a stand-in that reproduces the load path
// the module owns — GET /chat/history?session_id=<thread>, paint only while
// ctx.isCurrent() — so the stale-load drop and the cross-thread isolation the
// view is responsible for (it hands over the per-selection ctx) are asserted
// through the real contract, not through a re-implementation.
//
// (Sources (n) + the stop chip) lives inside that module, an IIFE with no
// test seam: its four pure helpers are lifted out of the shipped source text and
// evaluated with the shipped MemdaCore.esc(), so a regression in the escaping
// fails here rather than inside a hand-rebuilt copy.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readLogicalSource } = require('./helpers/source-slice.js');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaChatView = require('../public/js/memda/views/chat.js');
const MEMDA_JS = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'memda.js'));
// The conversation renderer the view mounts (it was MD.renderChatConversation
// inside memda.js). The pure chat-part helpers below are lifted from THIS module.
const CHAT_CONVERSATION_JS = fs.readFileSync(
  path.join(__dirname, '../public/js/memda/chat-conversation.js'), 'utf8');
const MEMDA_CORE_JS = fs.readFileSync(path.join(__dirname, '../public/js/memda-core.js'), 'utf8');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function thread(overrides) {
  return Object.assign({
    id: 'chat-1',
    title: 'Chat one',
    kind: 'chat',
    ref: null,
    pinned: 0,
    archived: false,
    created_at_ms: 1000,
    updated_at_ms: 2000,
  }, overrides || {});
}

const HOME = thread({ id: 'default', title: 'Home', kind: 'home', updated_at_ms: 100 });

// Fake transport: records every call, answers from `handler`.
function fakeApi(handler) {
  const calls = [];
  const record = (method, apiPath, body, opts) => { calls.push({ method, path: apiPath, body, opts }); };
  return {
    calls,
    get(apiPath, opts) {
      record('GET', apiPath, undefined, opts);
      return Promise.resolve(handler ? handler('GET', apiPath) : { threads: [] });
    },
    post(apiPath, body, opts) {
      record('POST', apiPath, body, opts);
      return Promise.resolve(handler ? handler('POST', apiPath, body) : {});
    },
    patch(apiPath, body, opts) {
      record('PATCH', apiPath, body, opts);
      return Promise.resolve(handler ? handler('PATCH', apiPath, body) : {});
    },
  };
}

function makeCtx(api, opts) {
  const options = opts || {};
  const navigations = [];
  const badges = { count: 0 };
  let current = true;
  return {
    api,
    signal: options.signal,
    surface: 'desktop',
    params: options.params || {},
    isCurrent() { return current; },
    navigate(id, params) { navigations.push([id, params]); },
    refreshBadges() { badges.count += 1; },
    _navigations: navigations,
    _badges: badges,
    _setCurrent(value) { current = value; },
  };
}

// Stand-in for the shared conversation module the view mounts — it was
// memda.js's MD.renderChatConversation. The shipped loader clears the pane,
// fetches /chat/history?session_id=<thread> and paints only while ctx.isCurrent()
// still holds; the view owns that ctx, so this is where "selecting a thread loads
// its history" and "a stale load is dropped" become observable.
function installRenderer() {
  const entries = [];
  globalThis.MemdaChatConversation = {
    mount(pane, ctx, threadId) {
      const entry = {
        pane, ctx, threadId, painted: null, dropped: false, settled: false, unmounted: false,
        unmount() { entry.unmounted = true; },
      };
      entries.push(entry);
      pane.dataset.memdaThreadId = threadId;
      entry.promise = Promise.resolve(
        ctx.api.get('/chat/history?session_id=' + encodeURIComponent(threadId) + '&limit=200', { signal: ctx.signal }),
      ).then((result) => {
        entry.settled = true;
        if (!ctx.isCurrent()) { entry.dropped = true; return; }
        const messages = (result && result.data) || [];
        entry.painted = messages;
        pane.textContent = '';
        const body = document.createElement('div');
        body.className = 'memda-chat-msgs';
        body.textContent = messages.map((m) => m.content).join('\n');
        pane.appendChild(body);
      });
      return entry;
    },
  };
  return entries;
}

function uninstallRenderer() {
  delete globalThis.MemdaChatConversation;
}

function rowIds(container) {
  return container.querySelectorAll('.md-chat-thread').map((row) => row.dataset.memdaThreadId);
}

function rowFor(container, id) {
  return container.querySelectorAll('.md-chat-thread').find((row) => row.dataset.memdaThreadId === id);
}

function action(container, name) {
  return container.querySelector('[data-memda-chat-action="' + name + '"]');
}

function paneText(container) {
  const pane = container.querySelector('.md-chat-conversation');
  const msgs = pane && pane.querySelector('.memda-chat-msgs');
  return msgs ? msgs.textContent : '';
}

function lastCall(api, method) {
  const matched = api.calls.filter((call) => call.method === method);
  return matched[matched.length - 1] || null;
}

// -- The thread list ----------------------------------------------

test('the list is Home, then pinned, then updated_at_ms desc; archived is behind the toggle', async () => {
  const api = fakeApi(() => ({
    threads: [
      thread({ id: 'chat-old', title: 'Old chat', updated_at_ms: 300 }),
      HOME,
      thread({ id: 'chat-new', title: 'New chat', updated_at_ms: 900 }),
      thread({ id: 'chat-pin', title: 'Pinned chat', pinned: 1, updated_at_ms: 200 }),
      thread({ id: 'chat-arch', title: 'Archived chat', archived: true, updated_at_ms: 800 }),
    ],
  }));
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaChatView.mount(container, ctx);
  await flush();

  assert.equal(api.calls[0].method, 'GET', 'the list is the first request');
  assert.equal(api.calls[0].path, MemdaChatView.LIST_QUERY);
  assert.equal(MemdaChatView.LIST_QUERY, '/chat/threads?include_archived=1&limit=200');
  assert.ok(api.calls[0].opts && 'signal' in api.calls[0].opts, 'the list request is abortable through ctx.signal');

  assert.deepEqual(rowIds(container), ['default', 'chat-pin', 'chat-new', 'chat-old'],
    'Home is pinned at the top, then pinned threads, then most recently updated');
  assert.equal(rowFor(container, 'default').dataset.memdaThreadKind, 'home');
  assert.equal(rowFor(container, 'chat-pin').dataset.pinned, '1');

  // (the list above already proves the archived thread starts hidden)
  const box = container.querySelector('.md-chat-archived-box');
  box.checked = true;
  box.onchange();
  assert.deepEqual(rowIds(container), ['default', 'chat-pin', 'chat-new', 'chat-arch', 'chat-old'],
    'the archived thread appears, sorted into the updated_at_ms order');
  assert.equal(rowFor(container, 'chat-arch').dataset.archived, '1');

  box.checked = false;
  box.onchange();
  assert.deepEqual(rowIds(container), ['default', 'chat-pin', 'chat-new', 'chat-old'], 'and hides again');
});

test('new / rename / pin / archive call the thread routes with the right body', async () => {
  const api = fakeApi((method, apiPath, body) => {
    if (method === 'GET') return { threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] };
    if (method === 'POST') return { thread: thread({ id: 'chat-made', title: 'New chat', updated_at_ms: 900 }) };
    if (method === 'PATCH') return { thread: thread({ id: 'chat-a', title: (body && body.title) || 'Alpha' }) };
    return {};
  });
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaChatView.mount(container, ctx);
  await flush();

  // New chat
  action(container, 'new').onclick();
  await flush();
  const post = lastCall(api, 'POST');
  assert.equal(post.path, '/chat/threads');
  assert.deepEqual(post.body, {}, 'a new chat sends no kind - the server mints a `chat` thread');
  assert.ok(post.opts && 'signal' in post.opts);
  assert.ok(rowFor(container, 'chat-made'), 'the created thread is listed');
  assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'chat-made',
    'and it becomes the selected thread');

  // Rename
  rowFor(container, 'chat-a').onclick();
  await flush();
  action(container, 'rename').onclick();
  const input = container.querySelector('.md-chat-rename-input');
  assert.equal(input.value, 'Alpha', 'the rename input is seeded with the current title');
  input.value = '  Renamed chat  ';
  action(container, 'rename-save').onclick();
  await flush();
  const rename = lastCall(api, 'PATCH');
  assert.equal(rename.path, '/chat/threads/chat-a');
  assert.deepEqual(rename.body, { title: 'Renamed chat' }, 'the title is trimmed');

  // Pin
  action(container, 'pin').onclick();
  await flush();
  const pin = lastCall(api, 'PATCH');
  assert.equal(pin.path, '/chat/threads/chat-a');
  assert.deepEqual(pin.body, { pinned: true });

  // Archive
  action(container, 'archive').onclick();
  await flush();
  const archive = lastCall(api, 'PATCH');
  assert.equal(archive.path, '/chat/threads/chat-a');
  assert.deepEqual(archive.body, { archived: true });
});

test('archiving the open thread moves to Home; an archived thread offers Restore', async () => {
  let archived = false;
  const api = fakeApi((method, apiPath, body) => {
    if (method === 'GET') return { threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', archived, updated_at_ms: 500 })] };
    if (method === 'PATCH') {
      archived = !!body.archived;
      return { thread: thread({ id: 'chat-a', title: 'Alpha', archived, updated_at_ms: 500 }) };
    }
    return {};
  });
  const container = document.createElement('div');
  MemdaChatView.mount(container, makeCtx(api));
  await flush();

  rowFor(container, 'chat-a').onclick();
  await flush();
  assert.equal(action(container, 'archive').textContent, 'Archive');
  action(container, 'archive').onclick();
  await flush();
  assert.deepEqual(lastCall(api, 'PATCH').body, { archived: true });
  assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'default',
    'the archived thread left the list, so the view opens Home');
  assert.ok(!rowFor(container, 'chat-a'), 'and the archived row is hidden');

  const box = container.querySelector('.md-chat-archived-box');
  box.checked = true;
  box.onchange();
  rowFor(container, 'chat-a').onclick();
  await flush();
  assert.equal(action(container, 'archive').textContent, 'Restore', 'an archived thread offers Restore');
  action(container, 'archive').onclick();
  await flush();
  assert.deepEqual(lastCall(api, 'PATCH').body, { archived: false });
  assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'chat-a',
    'restoring keeps the thread open');
  assert.equal(action(container, 'archive').textContent, 'Archive');
});

test('Home cannot be renamed or archived (and an empty rename is refused)', async () => {
  const api = fakeApi(() => ({
    threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })],
  }));
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaChatView.mount(container, ctx);
  await flush();

  assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'default',
    'Home is the initial thread');
  assert.equal(container.querySelector('.md-chat-title').textContent, 'Home');
  assert.equal(action(container, 'rename').disabled, true, 'Home cannot be renamed');
  assert.equal(action(container, 'archive').disabled, true, 'Home cannot be archived');
  assert.equal(action(container, 'pin').disabled, false, 'Home can still be pinned');

  action(container, 'rename').onclick();
  action(container, 'archive').onclick();
  await flush();
  assert.equal(api.calls.filter((call) => call.method === 'PATCH').length, 0,
    'neither action reaches the server for Home');

  // An empty name is refused before the request.
  rowFor(container, 'chat-a').onclick();
  await flush();
  action(container, 'rename').onclick();
  container.querySelector('.md-chat-rename-input').value = '   ';
  action(container, 'rename-save').onclick();
  await flush();
  assert.equal(api.calls.filter((call) => call.method === 'PATCH').length, 0, 'a blank name is not sent');
  assert.equal(container.querySelector('.md-chat-header-error').hidden, false, 'the refusal is shown in the header');
});

// -- The kind badge renders only when it adds information -------

test('the kind badge is hidden when it repeats the title, shown when it differs', async () => {
  const api = fakeApi(() => ({
    threads: [
      HOME,
      thread({ id: 'chat-a', title: 'chat', kind: 'chat', updated_at_ms: 500 }),
      thread({ id: 'review-ctm-3', title: 'Review notes', kind: 'review', updated_at_ms: 400 }),
    ],
  }));
  const container = document.createElement('div');
  MemdaChatView.mount(container, makeCtx(api));
  await flush();

  const kind = container.querySelector('.md-chat-kind');
  assert.equal(container.querySelector('.md-chat-title').textContent, 'Home');
  assert.equal(kind.textContent, 'Home', 'the label stays in the DOM (parity, tests)');
  assert.equal(kind.hidden, true, 'a Home thread titled "Home" must not show "Home" twice');

  rowFor(container, 'chat-a').onclick();
  await flush();
  assert.equal(kind.textContent, 'Chat');
  assert.equal(kind.hidden, true, 'the comparison is case-insensitive and trimmed');

  rowFor(container, 'review-ctm-3').onclick();
  await flush();
  assert.equal(kind.textContent, 'Review');
  assert.equal(kind.hidden, false, 'a kind that differs from the title still shows');
});

// -- The load path -------------------------------------

test('selecting a thread loads history?session_id=<id>, and thread B never shows thread A', async () => {
  const HISTORY = {
    'chat-a': [{ role: 'user', content: 'A-ONLY-P' }, { role: 'assistant', content: 'A-ONLY-A' }],
    'chat-b': [{ role: 'user', content: 'B-ONLY-P' }, { role: 'assistant', content: 'B-ONLY-A' }],
  };
  installRenderer();
  try {
    const api = fakeApi((method, apiPath) => {
      if (apiPath === MemdaChatView.LIST_QUERY) {
        return { threads: [HOME, thread({ id: 'chat-a', title: 'A', updated_at_ms: 500 }), thread({ id: 'chat-b', title: 'B', updated_at_ms: 400 })] };
      }
      const sessionId = decodeURIComponent(String(apiPath).split('session_id=')[1].split('&')[0]);
      return { data: HISTORY[sessionId] || [] };
    });
    const ctx = makeCtx(api);
    const container = document.createElement('div');
    MemdaChatView.mount(container, ctx);
    await flush();

    assert.equal(paneText(container), '', 'Home has no history in this fixture');

    rowFor(container, 'chat-a').onclick();
    await flush();
    const historyCall = api.calls.find((call) => call.path.indexOf('/chat/history?session_id=chat-a') === 0);
    assert.ok(historyCall, 'selecting a thread loads its own history, by session_id');
    assert.equal(historyCall.path, '/chat/history?session_id=chat-a&limit=200');
    assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'chat-a');
    assert.match(paneText(container), /A-ONLY-P/);
    assert.match(paneText(container), /A-ONLY-A/);
    assert.doesNotMatch(paneText(container), /B-ONLY/, 'thread B is not in A');

    rowFor(container, 'chat-b').onclick();
    await flush();
    assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'chat-b');
    assert.match(paneText(container), /B-ONLY-P/);
    assert.doesNotMatch(paneText(container), /A-ONLY/, 'thread A is gone from B');
  } finally {
    uninstallRenderer();
  }
});

test('a stale history load after switching threads is dropped (ctx.isCurrent())', async () => {
  let releaseFirst = null;
  installRenderer();
  try {
    const api = fakeApi((method, apiPath) => {
      if (apiPath === MemdaChatView.LIST_QUERY) {
        return { threads: [HOME, thread({ id: 'chat-a', title: 'A', updated_at_ms: 500 }), thread({ id: 'chat-b', title: 'B', updated_at_ms: 400 })] };
      }
      if (apiPath.indexOf('session_id=chat-a') !== -1) {
        return new Promise((resolve) => { releaseFirst = () => resolve({ data: [{ role: 'user', content: 'SLOW-A' }] }); });
      }
      return { data: [{ role: 'user', content: 'FAST-B' }] };
    });
    const ctx = makeCtx(api);
    const container = document.createElement('div');
    MemdaChatView.mount(container, ctx);
    await flush();

    rowFor(container, 'chat-a').onclick();
    rowFor(container, 'chat-b').onclick();
    await flush();
    assert.match(paneText(container), /FAST-B/);

    releaseFirst();
    await flush();
    await flush();
    assert.equal(paneText(container).includes('SLOW-A'), false,
      'the late reply for A never paints into the pane after the switch to B');
    assert.match(paneText(container), /FAST-B/, 'and B is left alone');
  } finally {
    uninstallRenderer();
  }
});

test('unmounting drops an in-flight load', async () => {
  let release = null;
  installRenderer();
  try {
    const api = fakeApi((method, apiPath) => {
      if (apiPath === MemdaChatView.LIST_QUERY) return { threads: [HOME] };
      return new Promise((resolve) => { release = () => resolve({ data: [{ role: 'user', content: 'LATE' }] }); });
    });
    const ctx = makeCtx(api);
    const container = document.createElement('div');
    const handle = MemdaChatView.mount(container, ctx);
    await flush();

    ctx._setCurrent(false);
    handle.unmount();
    release();
    await flush();
    await flush();
    assert.equal(paneText(container).includes('LATE'), false, 'a handler that is gone paints nothing');
  } finally {
    uninstallRenderer();
  }
});

// -- A thread the list does not carry --------------------------------

test('an unlisted id is shown as its own thread (review-<ctmSessionId>)', async () => {
  installRenderer();
  try {
    const api = fakeApi((method, apiPath) => {
      if (apiPath === MemdaChatView.LIST_QUERY) return { threads: [HOME] };
      return { data: [{ role: 'user', content: 'REVIEW-TURN' }] };
    });
    const ctx = makeCtx(api, { params: { thread: 'review-ctm-42' } });
    const container = document.createElement('div');
    MemdaChatView.mount(container, ctx);
    await flush();

    assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'review-ctm-42');
    assert.equal(container.querySelector('.md-chat-kind').textContent, 'Review');
    assert.ok(api.calls.some((call) => call.path === '/chat/history?session_id=review-ctm-42&limit=200'),
      'the review thread loads its own history even though the server has no row yet');
    assert.match(paneText(container), /REVIEW-TURN/);
    assert.deepEqual(rowIds(container), ['default'], 'the list still shows only what the server returned');
  } finally {
    uninstallRenderer();
  }
});

test('classifyThreadId names every id shape the server mints', () => {
  assert.deepEqual(MemdaChatView.classifyThreadId('default'), { kind: 'home', ref: null });
  assert.deepEqual(MemdaChatView.classifyThreadId('review-ctm-7'), { kind: 'review', ref: 'ctm-7' });
  assert.deepEqual(MemdaChatView.classifyThreadId('job-123'), { kind: 'job', ref: '123' });
  assert.deepEqual(MemdaChatView.classifyThreadId('slack-T-ch-1'), { kind: 'slack', ref: 'T-ch-1' });
  assert.deepEqual(MemdaChatView.classifyThreadId('chat-abc'), { kind: 'chat', ref: null });
  assert.deepEqual(MemdaChatView.classifyThreadId(null), { kind: 'chat', ref: null });
});

// -- Sources (n) + the stop chip (memda.js) ------------------

function extractSpan(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, 'source: marker not found: ' + marker);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('source: unterminated span for ' + marker);
}

// The conversation module is an IIFE too: lift the shipped helpers out of the
// shipped text and give them the shipped MemdaCore.esc().
function loadChatPartHelpers() {
  const script = [
    extractSpan(MEMDA_CORE_JS, 'function esc('),
    extractSpan(CHAT_CONVERSATION_JS, 'function _chatSourceTypeLabel('),
    extractSpan(CHAT_CONVERSATION_JS, 'function _renderContextSources('),
    extractSpan(CHAT_CONVERSATION_JS, 'function _chatStopReasonText('),
    extractSpan(CHAT_CONVERSATION_JS, 'function _renderChatStopChip('),
    'return {',
    '  sources: _renderContextSources,',
    '  stopChip: _renderChatStopChip,',
    '  stopText: _chatStopReasonText,',
    '  typeLabel: _chatSourceTypeLabel,',
    '};',
  ].join('\n');
  return new Function(script)();
}

test('Sources (n) renders n labelled items and is absent at n=0', () => {
  const helpers = loadChatPartHelpers();

  assert.equal(helpers.sources([]), '', 'no sources, no <details>');
  assert.equal(helpers.sources(null), '', 'no sources, no <details>');

  const one = helpers.sources([{ type: 'memory', id: 'm1', label: 'Deploy runbook' }]);
  assert.match(one, /<details class="md-sources">/);
  assert.match(one, /<summary>Sources \(1\)<\/summary>/);
  assert.match(one, /Deploy runbook/);
  assert.match(one, /md-source-type">Memory</);

  const two = helpers.sources([
    { type: 'knowledge', id: 'k1', label: 'Release process' },
    { type: 'session', id: 's1', label: 'Earlier session', via: 'brain' },
  ]);
  assert.match(two, /<summary>Sources \(2\)<\/summary>/);
  assert.equal((two.match(/class="md-source"/g) || []).length, 2, 'one row per source');
  assert.match(two, /Release process/);
  assert.match(two, /md-source-via">brain</, '`via` is shown');
  assert.match(two, /md-source-type">Session</);

  // An unknown type falls through to the raw value rather than to a lookup miss.
  assert.equal(helpers.typeLabel('mystery'), 'mystery');
  assert.equal(helpers.typeLabel(null), 'Source');
});

test('a hostile source label renders inert', () => {
  const helpers = loadChatPartHelpers();
  const html = helpers.sources([
    { type: 'knowledge', id: 'k1', label: '<img src=x onerror="alert(1)">' },
    { type: 'memory', id: 'm1', label: 'x', via: '"><script>bad()</script>' },
  ]);
  assert.equal(html.includes('<img'), false, 'a label cannot open a tag');
  assert.equal(html.includes('<script'), false, 'a via cannot open a tag');
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.equal(html.includes('onerror="alert'), false);
});

test('the stop chip names the reason, and is absent on a clean finish', () => {
  const helpers = loadChatPartHelpers();
  assert.equal(helpers.stopChip(null), '');
  assert.equal(helpers.stopChip(''), '');
  assert.equal(helpers.stopChip('unknown-reason'), '');

  assert.match(helpers.stopChip('tool_budget'), /Stopped: tool budget reached/);
  assert.match(helpers.stopChip('turn_budget'), /Stopped: turn budget reached/);
  assert.match(helpers.stopChip('timeout'), /Stopped: time limit reached/);
  assert.match(helpers.stopChip('timeout'), /class="md-stop-chip"/);
  assert.equal(helpers.stopText('tool_budget'), 'tool budget reached');
  assert.equal(helpers.stopText('turn_budget'), 'turn budget reached');
  assert.equal(helpers.stopText('timeout'), 'time limit reached');
});

test('the assistant turn renders both, and the branch UI is gone from the renderer', () => {
  const renderChatUI = extractSpan(CHAT_CONVERSATION_JS, 'function renderChatUI(');
  assert.match(renderChatUI, /_renderContextSources\(/, 'each assistant turn asks for its sources');
  assert.match(renderChatUI, /_renderChatStopChip\(/, 'and for its stop chip');
  assert.equal(CHAT_CONVERSATION_JS.includes('_switchBranch'), false, 'edit-and-branch is deleted');
  assert.equal(CHAT_CONVERSATION_JS.includes('md-branch'), false, 'and so is its markup');
  assert.equal(MEMDA_JS.includes('_switchBranch'), false, 'and it never comes back to memda.js');
});

test('a click selects a thread exactly once (the open button bubbles to the row; only the row handles it)', async () => {
  const entries = installRenderer();
  try {
    const api = fakeApi((method, apiPath) => {
      if (apiPath === MemdaChatView.LIST_QUERY) return { threads: [HOME, thread({ id: 'chat-a', title: 'A', updated_at_ms: 500 })] };
      return { data: [] };
    });
    const container = document.createElement('div');
    MemdaChatView.mount(container, makeCtx(api));
    await flush();
    const row = rowFor(container, 'chat-a');
    assert.equal(row.querySelector('.md-chat-thread-open').onclick || null, null,
      'a handler on the button as well as the row would select twice per click and orphan the first history load');
    const before = entries.length;
    row.onclick();
    await flush();
    assert.equal(entries.length - before, 1, 'one renderer call per selection');
  } finally {
    uninstallRenderer();
  }
});

// -- The sidebar groups threads by kind ----------------
//
// The sidebar is: an un-headed Home + pinned block (exactly what used to be the
// whole list), then one group per kind — Chats (chat + review + any unknown
// kind), Slack, Jobs — each a header row with its row count. Slack and Jobs are
// collapsible and remember that in localStorage; the group of the open thread is
// always expanded. The collapse state is read through try/catch, so a browser
// whose localStorage accessors throw still renders the list.

// A localStorage whose value the test can read back / seed, restored after.
function installLocalStorage(stub) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
  const previous = globalThis.localStorage;
  globalThis.localStorage = stub;
  return function restore() {
    if (had) globalThis.localStorage = previous;
    else delete globalThis.localStorage;
  };
}

function memoryStorage(initial) {
  const store = Object.assign({}, initial || {});
  return {
    _store: store,
    getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
    setItem(key, value) { store[key] = String(value); },
    removeItem(key) { delete store[key]; },
  };
}

function groupHead(container, key) {
  return container.querySelectorAll('.md-chat-group-head').find((n) => n.dataset.memdaChatGroup === key) || null;
}

function groupKeys(container) {
  return container.querySelectorAll('.md-chat-group-head').map((n) => n.dataset.memdaChatGroup);
}

function groupCount(container, key) {
  const head = groupHead(container, key);
  const count = head && head.querySelector('.md-chat-group-count');
  return count ? count.textContent : null;
}

// The sidebar in document order, headers and rows interleaved.
function listEntries(container) {
  const body = container.querySelector('.md-chat-threads');
  return body.children.map((child) => (
    child.dataset && child.dataset.memdaChatGroup
      ? 'group:' + child.dataset.memdaChatGroup
      : 'thread:' + (child.dataset && child.dataset.memdaThreadId)
  ));
}

// One thread per group (two for Slack), one pinned chat thread, one review
// thread and one unknown kind (which must land in Chats), spread over distinct
// updated_at_ms values so the in-group order is observable.
function groupedThreads() {
  return [
    HOME,
    thread({ id: 'chat-pin', title: 'Pinned chat', kind: 'chat', pinned: 1, updated_at_ms: 900 }),
    thread({ id: 'chat-new', title: 'Newest chat', kind: 'chat', updated_at_ms: 700 }),
    thread({ id: 'review-ctm-9', title: 'Review notes', kind: 'review', updated_at_ms: 400 }),
    thread({ id: 'widget-1', title: 'Mystery kind', kind: 'widget', updated_at_ms: 300 }),
    thread({ id: 'slack-T-D-2', title: 'Slack newer', kind: 'slack', updated_at_ms: 600 }),
    thread({ id: 'slack-T-D-1', title: 'Slack older', kind: 'slack', updated_at_ms: 200 }),
    thread({ id: 'job-7', title: 'Nightly job', kind: 'job', updated_at_ms: 100 }),
  ];
}

test('groups render Home/pinned, Chats, Slack, Jobs with counts, in that order', async () => {
  const restore = installLocalStorage(memoryStorage());
  try {
    const api = fakeApi(() => ({ threads: groupedThreads() }));
    const container = document.createElement('div');
    MemdaChatView.mount(container, makeCtx(api));
    await flush();

    assert.deepEqual(listEntries(container), [
      'thread:default', 'thread:chat-pin', // the un-headed Home + pinned block
      'group:chat', 'thread:chat-new', 'thread:review-ctm-9', 'thread:widget-1',
      'group:slack', 'thread:slack-T-D-2', 'thread:slack-T-D-1',
      'group:job', 'thread:job-7',
    ], 'Home + pinned first without a header, then Chats, Slack, Jobs');

    assert.deepEqual(groupKeys(container), ['chat', 'slack', 'job'], 'groups render in order');
    assert.equal(groupHead(container, 'chat').querySelector('.md-chat-group-label').textContent, 'Chats');
    assert.equal(groupHead(container, 'slack').querySelector('.md-chat-group-label').textContent, 'Slack');
    assert.equal(groupHead(container, 'job').querySelector('.md-chat-group-label').textContent, 'Jobs');

    // The count is the number of rows the group actually shows: the pinned chat
    // thread lives in the top block, not in Chats.
    assert.equal(groupCount(container, 'chat'), '3', 'chat + review + unknown kind share Chats');
    assert.equal(groupCount(container, 'slack'), '2');
    assert.equal(groupCount(container, 'job'), '1');

    // Rows keep the updated_at_ms desc order inside their group.
    assert.deepEqual(rowIds(container), [
      'default', 'chat-pin', 'chat-new', 'review-ctm-9', 'widget-1', 'slack-T-D-2', 'slack-T-D-1', 'job-7',
    ]);

    // Slack/Jobs are the collapsible ones; Chats is not.
    assert.equal(groupHead(container, 'chat').getAttribute('aria-expanded'), null, 'Chats is not collapsible');
    assert.equal(groupHead(container, 'slack').getAttribute('aria-expanded'), 'true');
    assert.equal(groupHead(container, 'job').getAttribute('aria-expanded'), 'true');
  } finally {
    restore();
  }
});

test('an empty group renders no header at all', async () => {
  const restore = installLocalStorage(memoryStorage());
  try {
    const api = fakeApi(() => ({
      threads: [HOME, thread({ id: 'chat-new', title: 'Newest chat', kind: 'chat', updated_at_ms: 700 })],
    }));
    const container = document.createElement('div');
    MemdaChatView.mount(container, makeCtx(api));
    await flush();

    assert.deepEqual(groupKeys(container), ['chat'], 'only the non-empty group has a header');
    assert.deepEqual(listEntries(container), ['thread:default', 'group:chat', 'thread:chat-new']);

    // Home alone is exactly the old list: no headers at all.
    const homeOnly = document.createElement('div');
    MemdaChatView.mount(homeOnly, makeCtx(fakeApi(() => ({ threads: [HOME] }))));
    await flush();
    assert.deepEqual(groupKeys(homeOnly), []);
    assert.deepEqual(listEntries(homeOnly), ['thread:default']);
  } finally {
    restore();
  }
});

test('the collapse state survives a reload, and a throwing localStorage never breaks rendering', async () => {
  const storage = memoryStorage();
  const restore = installLocalStorage(storage);
  try {
    const api = fakeApi(() => ({ threads: groupedThreads() }));
    const container = document.createElement('div');
    const handle = MemdaChatView.mount(container, makeCtx(api));
    await flush();

    assert.ok(rowFor(container, 'slack-T-D-2'), 'Slack starts expanded');
    groupHead(container, 'slack').onclick();
    assert.equal(groupHead(container, 'slack').getAttribute('aria-expanded'), 'false');
    assert.equal(rowFor(container, 'slack-T-D-2'), undefined, 'a collapsed group renders none of its rows');
    assert.equal(groupCount(container, 'slack'), '2', 'the header keeps its count while collapsed');
    assert.equal(groupHead(container, 'job').getAttribute('aria-expanded'), 'true', 'the other group is untouched');
    assert.deepEqual(JSON.parse(storage.getItem(MemdaChatView.GROUP_COLLAPSE_KEY)), { slack: true, job: false },
      'the collapse is persisted under memda.chat.groupCollapsed');

    handle.unmount();
    // A reload: a fresh mount (fresh DOM) reads the same storage.
    const reloaded = document.createElement('div');
    MemdaChatView.mount(reloaded, makeCtx(fakeApi(() => ({ threads: groupedThreads() }))));
    await flush();
    assert.equal(groupHead(reloaded, 'slack').getAttribute('aria-expanded'), 'false', 'Slack is still collapsed');
    assert.equal(rowFor(reloaded, 'slack-T-D-2'), undefined);
    assert.equal(groupHead(reloaded, 'job').getAttribute('aria-expanded'), 'true');
  } finally {
    restore();
  }

  // Storage that throws on read AND on write must not stop the render.
  const boom = {
    getItem() { throw new Error('storage disabled'); },
    setItem() { throw new Error('storage disabled'); },
  };
  const restoreBoom = installLocalStorage(boom);
  try {
    const container = document.createElement('div');
    MemdaChatView.mount(container, makeCtx(fakeApi(() => ({ threads: groupedThreads() }))));
    await flush();
    assert.deepEqual(rowIds(container), [
      'default', 'chat-pin', 'chat-new', 'review-ctm-9', 'widget-1', 'slack-T-D-2', 'slack-T-D-1', 'job-7',
    ], 'the list renders with a throwing localStorage');
    assert.equal(groupHead(container, 'slack').getAttribute('aria-expanded'), 'true', 'everything is expanded');

    groupHead(container, 'job').onclick(); // must not throw
    assert.equal(groupHead(container, 'job').getAttribute('aria-expanded'), 'false');
    assert.equal(rowFor(container, 'job-7'), undefined);
  } finally {
    restoreBoom();
  }
});

test('the group of the open thread is always expanded', async () => {
  const storage = memoryStorage();
  storage.setItem(MemdaChatView.GROUP_COLLAPSE_KEY, JSON.stringify({ slack: true, job: true }));
  const restore = installLocalStorage(storage);
  try {
    const api = fakeApi(() => ({ threads: groupedThreads() }));
    const ctx = makeCtx(api, { params: { thread: 'slack-T-D-1' } });
    const container = document.createElement('div');
    MemdaChatView.mount(container, ctx);
    await flush();

    assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'slack-T-D-1');
    assert.equal(groupHead(container, 'slack').getAttribute('aria-expanded'), 'true',
      'the stored "collapsed" is overridden for the group holding the open thread');
    assert.ok(rowFor(container, 'slack-T-D-1'), 'so the open thread is visible in its group');
    assert.equal(groupHead(container, 'job').getAttribute('aria-expanded'), 'false',
      'the other stored-collapsed group stays collapsed');

    // The active group's own header cannot collapse it out from under the open
    // thread — and the click leaves the stored state alone.
    groupHead(container, 'slack').onclick();
    assert.equal(groupHead(container, 'slack').getAttribute('aria-expanded'), 'true');
    assert.ok(rowFor(container, 'slack-T-D-1'));
    assert.deepEqual(JSON.parse(storage.getItem(MemdaChatView.GROUP_COLLAPSE_KEY)), { slack: true, job: true });
  } finally {
    restore();
  }
});

test('Show archived works inside a group (the row and the count move together)', async () => {
  const restore = installLocalStorage(memoryStorage());
  try {
    const threads = groupedThreads().concat([
      thread({ id: 'slack-T-D-arch', title: 'Archived slack', kind: 'slack', archived: true, updated_at_ms: 800 }),
    ]);
    const container = document.createElement('div');
    MemdaChatView.mount(container, makeCtx(fakeApi(() => ({ threads }))));
    await flush();

    assert.equal(groupCount(container, 'slack'), '2');
    assert.equal(rowFor(container, 'slack-T-D-arch'), undefined, 'an archived thread starts hidden');

    const box = container.querySelector('.md-chat-archived-box');
    box.checked = true;
    box.onchange();

    assert.equal(groupCount(container, 'slack'), '3', 'the group count follows the toggle');
    const row = rowFor(container, 'slack-T-D-arch');
    assert.ok(row, 'and the archived thread renders inside its group');
    assert.equal(row.dataset.archived, '1');
    const entries = listEntries(container);
    assert.equal(entries[entries.indexOf('group:slack') + 1], 'thread:slack-T-D-arch',
      'it is sorted into the Slack group by updated_at_ms desc');
    assert.ok(entries.indexOf('thread:slack-T-D-arch') < entries.indexOf('group:job'));

    box.checked = false;
    box.onchange();
    assert.equal(groupCount(container, 'slack'), '2');
    assert.equal(rowFor(container, 'slack-T-D-arch'), undefined, 'and hides again');
  } finally {
    restore();
  }
});

test('groupKeyFor keeps an unknown kind in Chats', () => {
  assert.equal(MemdaChatView.groupKeyFor({ id: 'chat-a', kind: 'chat' }), 'chat');
  assert.equal(MemdaChatView.groupKeyFor({ id: 'review-x', kind: 'review' }), 'chat');
  assert.equal(MemdaChatView.groupKeyFor({ id: 'mystery', kind: 'widget' }), 'chat');
  assert.equal(MemdaChatView.groupKeyFor({ id: 'slack-T-C', kind: 'slack' }), 'slack');
  assert.equal(MemdaChatView.groupKeyFor({ id: 'job-1', kind: 'job' }), 'job');
  // No kind (a thread the list has not carried yet): the id decides.
  assert.equal(MemdaChatView.groupKeyFor({ id: 'slack-T-C-1' }), 'slack');
  assert.equal(MemdaChatView.groupKeyFor(null), 'chat');
  assert.equal(MemdaChatView.GROUP_COLLAPSE_KEY, 'memda.chat.groupCollapsed');
});
