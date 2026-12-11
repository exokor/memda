'use strict';

// public/js/memda/views/inbox.js —
// the native Inbox view — driven through the real DOM shim and a fake ctx.api that
// records every call. No fetch, no globals: the view must take its transport from
// ctx and its DOM from createElement/textContent.
//
// Cases: render, Open/Done filters, Load more, click-to-expand (marks read),
// Done/Dismiss (removes the row), "Open thread" only when thread_id, the
// ctx.isCurrent() stale-write guard, HTML in a title/body staying text, banner
// badge() + the shell's setBadge rendering.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaInboxView = require('../public/js/memda/views/inbox.js');
const MemdaShell = require('../public/js/memda/shell.js');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function item(overrides) {
  return Object.assign({
    id: 'inb_0000000000000001',
    kind: 'slack_message',
    title: 'Alice pinged you',
    body: 'the body text',
    source_ref: null,
    thread_id: null,
    priority: 0,
    state: 'unread',
    payload: {},
    created_at_ms: Date.now() - 5 * 60 * 1000,
    updated_at_ms: Date.now() - 5 * 60 * 1000,
  }, overrides || {});
}

// Fake transport: records every call, answers from `handler` (or a fixed default).
function fakeApi(handler) {
  const calls = [];
  const answer = (method, apiPath, body, opts) => {
    calls.push({ method, path: apiPath, body, opts });
    return Promise.resolve(handler ? handler(method, apiPath, body) : { items: [], next_before: null });
  };
  return {
    calls,
    get(apiPath, opts) { calls.push({ method: 'GET', path: apiPath, opts }); return Promise.resolve(handler ? handler('GET', apiPath) : { items: [], next_before: null }); },
    patch(apiPath, body, opts) {
      calls.push({ method: 'PATCH', path: apiPath, body, opts });
      const id = decodeURIComponent(String(apiPath).split('/').pop());
      return Promise.resolve(handler ? handler('PATCH', apiPath, body) : { id, state: body && body.state });
    },
    post(apiPath, body, opts) { return answer('POST', apiPath, body, opts); },
  };
}

function makeCtx(api, opts) {
  const options = opts || {};
  const navigations = [];
  const badgeRefreshes = { count: 0 };
  let current = true;
  const ctx = {
    api,
    signal: options.signal,
    surface: 'desktop',
    params: {},
    isCurrent() { return current; },
    navigate(id, params) { navigations.push([id, params]); },
    refreshBadges() { badgeRefreshes.count += 1; },
    _navigations: navigations,
    _badgeRefreshes: badgeRefreshes,
    _setCurrent(value) { current = value; },
  };
  return ctx;
}

function rows(container) {
  return container.querySelectorAll('.memda-inbox-item');
}

function texts(nodes) {
  // A row's textContent concatenates kind + title + time + body + actions; the
  // title span is what these assertions are about.
  return nodes.map((n) => n.querySelector('.memda-inbox-title').textContent);
}

function descendants(node, out) {
  const list = out || [];
  for (const child of node.children || []) { list.push(child); descendants(child, list); }
  return list;
}

test('mount renders the open items from ctx.api and the empty state stays hidden', async () => {
  const api = fakeApi(() => ({
    items: [
      item({ id: 'inb_1', kind: 'approval', title: 'Approve deploy', priority: 1 }),
      item({ id: 'inb_2', kind: 'job_result', title: 'Job finished' }),
    ],
    next_before: null,
  }));
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaInboxView.mount(container, ctx);
  await flush();

  assert.equal(api.calls.length, 1, 'one list request');
  assert.equal(api.calls[0].method, 'GET');
  assert.equal(api.calls[0].path, '/inbox?state=unread,read', 'the Open filter is the default');
  assert.ok(api.calls[0].opts && 'signal' in api.calls[0].opts, 'the request is abortable through ctx.signal');

  const rendered = rows(container);
  assert.deepEqual(texts(rendered), ['Approve deploy', 'Job finished']);
  assert.equal(rendered[0].dataset.kind, 'approval');
  assert.equal(rendered[0].dataset.memdaInboxState, 'unread');
  assert.equal(rendered[0].className.includes('memda-inbox-item--priority'), true, 'priority 1 is styled');
  assert.equal(rendered[1].className.includes('memda-inbox-item--priority'), false);
  assert.equal(rendered[0].className.includes('memda-inbox-item--unread'), true);

  const empty = container.querySelector('.memda-inbox-empty');
  assert.equal(empty.hidden, true, 'items are present, so the empty state is hidden');
  assert.equal(empty.textContent, 'Nothing needs you right now.');
  assert.equal(container.querySelector('.memda-inbox-more').hidden, true, 'no cursor on a short page');
});

test('an empty page shows "Nothing needs you right now."', async () => {
  const api = fakeApi(() => ({ items: [], next_before: null }));
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();
  assert.equal(rows(container).length, 0);
  assert.equal(container.querySelector('.memda-inbox-empty').hidden, false);
});

test('the Done filter re-queries by state, and Load more walks the cursor', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('state=done') !== -1) return { items: [item({ id: 'inb_done', state: 'done', title: 'Dismissed thing' })], next_before: null };
    if (apiPath.indexOf('before=') !== -1) return { items: [item({ id: 'inb_old', title: 'Older' })], next_before: null };
    return { items: [item({ id: 'inb_new', title: 'Newer' })], next_before: '1234:inb_new' };
  });
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();

  const more = container.querySelector('.memda-inbox-more');
  assert.equal(more.hidden, false, 'a full page exposes Load more');
  more.onclick();
  await flush();
  // next_before is the opaque "<created_at_ms>:<id>" cursor and is passed back
  // verbatim (encoded) — the view never parses or renumbers it.
  assert.equal(api.calls[api.calls.length - 1].path, '/inbox?state=unread,read&before=1234%3Ainb_new');
  assert.deepEqual(texts(rows(container)), ['Newer', 'Older'], 'the page is appended, not replaced');

  container.querySelectorAll('.memda-inbox-filter')[1].onclick(); // Done
  await flush();
  assert.equal(api.calls[api.calls.length - 1].path, '/inbox?state=done,dismissed');
  assert.deepEqual(texts(rows(container)), ['Dismissed thing'], 'switching filters replaces the list');
});

test('Done PATCHes {state:"done"} and removes the row; Dismiss sets dismissed', async () => {
  const api = fakeApi((method, apiPath, body) => {
    if (method === 'PATCH') return { id: decodeURIComponent(apiPath.split('/').pop()), state: body.state };
    return { items: [item({ id: 'inb_1', title: 'First' }), item({ id: 'inb_2', title: 'Second' })], next_before: null };
  });
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaInboxView.mount(container, ctx);
  await flush();
  assert.equal(rows(container).length, 2);

  // NB: the DOM shim's class querySelector() pops its traversal stack, so with two
  // buttons it can hand back the last one; index explicitly.
  rows(container)[0].querySelectorAll('.memda-inbox-action')[0].onclick(); // Done
  await flush();
  const done = api.calls.find((c) => c.method === 'PATCH');
  assert.equal(done.path, '/inbox/inb_1');
  assert.deepEqual(done.body, { state: 'done' });
  assert.ok('signal' in done.opts, 'the write is abortable too');
  assert.deepEqual(texts(rows(container)), ['Second'], 'the row left the Open filter');
  assert.equal(ctx._badgeRefreshes.count >= 1, true, 'the nav badge is refreshed after a state change');

  const dismissBtn = rows(container)[0].querySelectorAll('.memda-inbox-action')[1];
  dismissBtn.onclick();
  await flush();
  const patched = api.calls.filter((c) => c.method === 'PATCH');
  assert.equal(patched.length, 2);
  assert.deepEqual(patched[1].body, { state: 'dismissed' });
  assert.equal(rows(container).length, 0);
  assert.equal(container.querySelector('.memda-inbox-empty').hidden, false, 'the empty state returns');
});

test('a rejected Done re-enables the row buttons and shows a per-row error line', async () => {
  const gate = deferred();
  const api = {
    calls: [],
    get() { return Promise.resolve({ items: [item({ id: 'inb_1', title: 'First' })], next_before: null }); },
    patch(apiPath, body, opts) { this.calls.push({ method: 'PATCH', path: apiPath, body, opts }); return gate.promise; },
  };
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();

  const row = rows(container)[0];
  const [done, dismiss] = row.querySelectorAll('.memda-inbox-action');
  done.onclick();
  assert.equal(done.disabled, true, 'the buttons are disabled while the PATCH is in flight');
  assert.equal(dismiss.disabled, true);
  assert.equal(container.querySelectorAll('.memda-inbox-row-error').length, 0, 'nothing is shown until the failure lands');

  gate.reject(new Error('offline'));
  await flush();
  await flush();

  const note = container.querySelector('.memda-inbox-row-error');
  assert.ok(note, 'the failure is visible, not swallowed');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'Could not update this item — try again.');
  assert.equal(done.disabled, false, 'the buttons come back on failure');
  assert.equal(dismiss.disabled, false);
  assert.deepEqual(texts(rows(container)), ['First'], 'the row is still there');
  assert.equal(api.calls.filter((c) => c.method === 'PATCH').length, 1, 'the failure is not retried behind the user');
});

test('a later successful action on the row clears the error line (same node, reused)', async () => {
  let attempt = 0;
  const api = {
    calls: [],
    get() { return Promise.resolve({ items: [item({ id: 'inb_1', title: 'First' })], next_before: null }); },
    patch(apiPath, body) {
      this.calls.push({ method: 'PATCH', path: apiPath, body });
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('offline'));
      return Promise.resolve({ id: 'inb_1', state: 'read' });
    },
  };
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();

  const row = rows(container)[0];
  row.querySelectorAll('.memda-inbox-action')[0].onclick(); // Done → rejected
  await flush();
  await flush();
  const note = container.querySelector('.memda-inbox-row-error');
  assert.equal(note.hidden, false);

  row.querySelector('.memda-inbox-item-top').onclick(); // expand → read-mark succeeds
  await flush();

  assert.equal(container.querySelectorAll('.memda-inbox-row-error').length, 1, 'the line is created once and reused');
  assert.equal(container.querySelector('.memda-inbox-row-error').hidden, true, 'the success cleared it');
  assert.equal(row.dataset.memdaInboxState, 'read');
});

test('a PATCH rejection that lands after ctx.isCurrent() went false writes nothing', async () => {
  const gate = deferred();
  const api = {
    calls: [],
    get() { return Promise.resolve({ items: [item({ id: 'inb_1', title: 'First' })], next_before: null }); },
    patch(apiPath, body, opts) { this.calls.push({ method: 'PATCH', path: apiPath, body, opts }); return gate.promise; },
  };
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaInboxView.mount(container, ctx);
  await flush();

  rows(container)[0].querySelectorAll('.memda-inbox-action')[0].onclick(); // Done
  ctx._setCurrent(false); // the user switched views while the PATCH was in flight
  gate.reject(new Error('offline'));
  await flush();
  await flush();

  assert.equal(container.querySelectorAll('.memda-inbox-row-error').length, 0, 'a torn-down view writes no error line');
  assert.equal(api.calls.filter((c) => c.method === 'PATCH').length, 1);
});

test('clicking an unread row expands it and PATCHes read exactly once; a read row stays put', async () => {
  const api = fakeApi((method, apiPath, body) => {
    if (method === 'PATCH') return { id: decodeURIComponent(apiPath.split('/').pop()), state: body.state };
    return {
      items: [item({ id: 'inb_unread', title: 'Unread one', state: 'unread' }), item({ id: 'inb_read', title: 'Read one', state: 'read' })],
      next_before: null,
    };
  });
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaInboxView.mount(container, ctx);
  await flush();

  const [first, second] = rows(container);
  const firstBody = first.querySelector('.memda-inbox-body');
  assert.equal(firstBody.hidden, true, 'the body starts collapsed');

  first.querySelector('.memda-inbox-item-top').onclick();
  await flush();
  assert.equal(firstBody.hidden, false, 'the body expanded');
  assert.equal(firstBody.textContent, 'the body text');
  const patches = api.calls.filter((c) => c.method === 'PATCH');
  assert.equal(patches.length, 1, 'opening an unread item marks it read once');
  assert.equal(patches[0].path, '/inbox/inb_unread');
  assert.deepEqual(patches[0].body, { state: 'read' });
  assert.equal(first.className.includes('memda-inbox-item--unread'), false, 'the unread marker went');
  assert.equal(first.dataset.memdaInboxState, 'read');
  assert.equal(ctx._badgeRefreshes.count, 1, 'the badge refreshes after the read-mark');

  // Toggling closed, then open again: still no second PATCH (it is no longer unread).
  first.querySelector('.memda-inbox-item-top').onclick();
  assert.equal(firstBody.hidden, true);
  first.querySelector('.memda-inbox-item-top').onclick();
  await flush();
  assert.equal(api.calls.filter((c) => c.method === 'PATCH').length, 1);

  second.querySelector('.memda-inbox-item-top').onclick();
  await flush();
  assert.equal(api.calls.filter((c) => c.method === 'PATCH').length, 1, 'a read item never re-marks');
  assert.equal(second.querySelector('.memda-inbox-body').hidden, false);
});

test('"Open thread" appears only with a thread_id and navigates to chat', async () => {
  const api = fakeApi(() => ({
    items: [
      item({ id: 'inb_thread', title: 'Has thread', thread_id: 'th-7' }),
      item({ id: 'inb_plain', title: 'No thread', thread_id: null }),
    ],
    next_before: null,
  }));
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaInboxView.mount(container, ctx);
  await flush();

  const [withThread, without] = rows(container);
  const actions = withThread.querySelectorAll('.memda-inbox-action');
  assert.equal(actions.length, 3);
  assert.equal(actions[2].textContent, 'Open thread');
  assert.equal(without.querySelectorAll('.memda-inbox-action').length, 2, 'no thread, no button');

  actions[2].onclick();
  assert.deepEqual(ctx._navigations, [['chat', { thread: 'th-7' }]]);
});

test('a response that lands after ctx.isCurrent() went false writes nothing', async () => {
  const gate = deferred();
  const api = {
    calls: [],
    get(apiPath, opts) { this.calls.push({ method: 'GET', path: apiPath, opts }); return gate.promise; },
    patch() { return Promise.resolve({}); },
  };
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaInboxView.mount(container, ctx);
  assert.equal(rows(container).length, 0);

  ctx._setCurrent(false); // the user switched views while the request was in flight
  gate.resolve({ items: [item({ title: 'STALE' })], next_before: null });
  await flush();
  await flush();

  assert.equal(rows(container).length, 0, 'the stale page never painted');
  assert.equal(container.textContent.indexOf('STALE'), -1);
});

test('markdown-ish HTML in a title or body is rendered as text, never as markup', async () => {
  const api = fakeApi(() => ({
    items: [item({
      id: 'inb_xss',
      title: '<img src=x onerror=1>',
      body: '<script>alert(1)</script><b>bold</b>',
    })],
    next_before: null,
  }));
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();

  const rendered = rows(container)[0];
  assert.equal(rendered.querySelector('.memda-inbox-title').textContent, '<img src=x onerror=1>');
  const tags = descendants(rendered).map((n) => n.tagName);
  assert.equal(tags.includes('img'), false, 'no img element was created');
  assert.equal(tags.includes('script'), false, 'no script element was created');
  assert.equal(tags.includes('b'), false, 'no b element was created');
  assert.equal(rendered.textContent.includes('<script>alert(1)</script><b>bold</b>'), true, 'the payload is inert text');
  assert.equal(rendered.textContent.includes('onerror'), true);
});

test('badge() asks the summary route and reports unread as a number', async () => {
  const seen = [];
  const api = {
    get(apiPath) { seen.push(apiPath); return Promise.resolve({ unread: 3, approvals_pending: 1 }); },
  };
  assert.equal(await MemdaInboxView.badge(api), 3);
  assert.deepEqual(seen, ['/inbox/summary']);
  assert.equal(MemdaInboxView.id, 'inbox');
  assert.equal(MemdaInboxView.title, 'Inbox');

  assert.equal(await MemdaInboxView.badge({ get: () => Promise.resolve({ unread: 0, approvals_pending: 0 }) }), 0);
  assert.equal(await MemdaInboxView.badge({ get: () => Promise.resolve({ unread: '7' }) }), 7, 'a string count is coerced');
  assert.equal(await MemdaInboxView.badge({ get: () => Promise.resolve({}) }), 0, 'a missing count is 0, not NaN');
  await assert.rejects(() => MemdaInboxView.badge({ get: () => Promise.reject(new Error('offline')) }), /offline/);
});

test('shell.setBadge draws the count inside the Inbox nav button and hides it at 0', async () => {
  const root = document.createElement('div');
  const chat = { id: 'chat', title: 'Chat', mount() { return { unmount() {} }; } };
  // A summary probe that never settles: the shell's own refreshBadges() (fired by
  // show()) cannot then race the explicit setBadge calls under test.
  const api = { get: () => new Promise(() => {}) };
  const shell = MemdaShell.create({ root, api, views: [chat, MemdaInboxView], initialView: 'chat' });

  const btn = root.querySelector('[data-memda-view="inbox"]');
  assert.ok(btn, 'the Inbox is a nav button');
  assert.equal(btn.textContent, 'Inbox', 'no badge until one is set');

  shell.setBadge('inbox', 3);
  const badge = btn.querySelector('.memda-subnav-badge');
  assert.ok(badge, 'the badge span lives inside its own nav button');
  assert.equal(badge.textContent, '3');
  assert.equal(badge.hidden, false);

  shell.setBadge('inbox', 0);
  assert.equal(badge.textContent, '', 'the count is cleared, not left stale');
  assert.equal(badge.hidden, true);

  // refreshBadges() is what decides who gets a badge; a view with no badge()
  // never grows one, and an unknown view id is a no-op rather than a throw.
  assert.equal(root.querySelector('[data-memda-view="chat"]').querySelector('.memda-subnav-badge'), null);
  assert.doesNotThrow(() => shell.setBadge('nope', 1));
});

test('shell.refreshBadges() fans out to badge() and reports a rejection instead of throwing', async () => {
  const root = document.createElement('div');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    const badged = {
      id: 'inbox',
      title: 'Inbox',
      mount() { return { unmount() {} }; },
      badge() { return Promise.resolve(4); },
    };
    const broken = {
      id: 'jobs',
      title: 'Jobs',
      mount() { return { unmount() {} }; },
      badge() { return Promise.reject(new Error('summary down')); },
    };
    const shell = MemdaShell.create({ root, api: {}, views: [badged, broken], initialView: 'inbox' });
    await flush();
    warnings.length = 0; // drop the show()-time pass; the pass below is the assertion
    await shell.refreshBadges();
    await flush();

    assert.equal(root.querySelector('[data-memda-view="inbox"]').querySelector('.memda-subnav-badge').textContent, '4');
    assert.equal(warnings.length, 1, 'the rejected probe is reported once (REPORT, never a silent swallow)');
    assert.equal(warnings[0][0], '[memda-shell] badge refresh failed');
    assert.equal(warnings[0][1], 'jobs');
    assert.equal(root.querySelector('[data-memda-view="jobs"]').querySelector('.memda-subnav-badge'), null,
      'a failed probe leaves no badge behind');
  } finally {
    console.warn = originalWarn;
  }
});

test('unmount() stops later writes', async () => {
  const gate = deferred();
  const api = {
    calls: [],
    get() { return gate.promise; },
    patch() { return Promise.resolve({}); },
  };
  const container = document.createElement('div');
  const handle = MemdaInboxView.mount(container, makeCtx(api));
  handle.unmount();
  gate.resolve({ items: [item({ title: 'AFTER-UNMOUNT' })], next_before: null });
  await flush();
  await flush();
  assert.equal(container.textContent.indexOf('AFTER-UNMOUNT'), -1);
  assert.equal(rows(container).length, 0);
});

test('the view source its own module owns stays inside the view boundary', () => {
  const source = require('node:fs').readFileSync(path.join(__dirname, '../public/js/memda/views/inbox.js'), 'utf8');
  for (const forbidden of ['fetch(', 'XMLHttpRequest', 'MD.api', 'window.api', 'innerHTML']) {
    assert.equal(source.includes(forbidden), false, `inbox.js must not use ${forbidden} (view boundary)`);
  }
});

// --- The approval card in the inbox ------------------------
//
// The inbox approval row renders the SHARED AgentUIPrimitives card (loaded as a
// browser global), reads the row it is about from GET /approvals/:id and sends
// its decision to POST /approvals/:id. The card speaks the primitive's decision
// vocabulary (allow_once/allow_always/deny) and the view maps it onto the
// server's (approve/approve_always/reject).

const AgentUIPrimitives = require('../public/js/agent-ui-primitives.js');

const APPROVAL_ID = 'apr_0000000000000001';

function approvalItem(overrides) {
  return item(Object.assign({
    id: 'inb_appr',
    kind: 'approval',
    title: 'slack.post → #fixture',
    payload: { approval_id: APPROVAL_ID },
    state: 'unread',
    priority: 1,
  }, overrides || {}));
}

function approvalRow(state, overrides) {
  return Object.assign({
    id: APPROVAL_ID,
    capability: 'slack.post',
    target: '#fixture',
    state: state,
    origin: 'chat:sess-1',
    envelope: { toolName: 'slack_send_message', input: { channel: 'C0FIXTURE', text: 'hello there' } },
    result: null,
  }, overrides || {});
}

test('an approval row renders the shared card and Approve POSTs {decision:"approve"}', async () => {
  assert.equal(typeof AgentUIPrimitives.createApprovalCard, 'function', 'the card is a browser global');
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath.indexOf('/approvals/') === 0) return approvalRow('pending');
    if (method === 'POST') return approvalRow('sent', { result: { ok: true, message_id: 'ts-1' } });
    return { items: [approvalItem()], next_before: null };
  });
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();
  await flush();

  assert.equal(api.calls.length, 2, 'the row costs exactly one approvals read');
  assert.equal(api.calls[1].method, 'GET');
  assert.equal(api.calls[1].path, '/approvals/' + APPROVAL_ID);

  const row = rows(container)[0];
  assert.equal(row.querySelector('.memda-inbox-title').textContent, 'slack.post → #fixture');
  assert.equal(row.dataset.approvalId, APPROVAL_ID);
  assert.equal(row.dataset.approvalState, 'pending');

  const card = row.querySelector('.agent-ui-approval');
  assert.ok(card, 'the shared approval card is rendered');
  assert.equal(card.dataset.status, 'pending');
  assert.equal(card.querySelector('.agent-ui-approval-title').textContent, 'slack.post → #fixture');
  assert.equal(
    card.querySelector('.agent-ui-approval-detail').textContent,
    JSON.stringify({ channel: 'C0FIXTURE', text: 'hello there' })
  );

  const buttons = card.querySelectorAll('[data-decision]');
  assert.equal(buttons.length, 3, 'approve / approve always / reject');
  assert.deepEqual(buttons.map((b) => b.textContent), ['Approve', 'Approve always', 'Reject']);
  assert.equal(row.querySelectorAll('.memda-inbox-action').length, 0, 'an approval row has no Done/Dismiss');

  buttons[0].click();
  await flush();
  await flush();

  const posted = api.calls.filter((c) => c.method === 'POST');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].path, '/approvals/' + APPROVAL_ID);
  assert.deepEqual(posted[0].body, { decision: 'approve' });
  assert.ok('signal' in posted[0].opts, 'the decision is abortable through ctx.signal');

  const stateLine = row.querySelector('.memda-inbox-approval-state');
  assert.equal(stateLine.hidden, false);
  assert.equal(stateLine.textContent, 'sent');
  assert.equal(row.dataset.approvalState, 'sent');
  assert.equal(card.dataset.status, 'resolved');
  for (const button of buttons) assert.equal(button.disabled, true, 'the buttons retire after a decision');
});

test('an approval row that already left `pending` shows its state and no buttons', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/approvals/') === 0) return approvalRow('sent', { result: { ok: true } });
    return { items: [approvalItem({ state: 'read' })], next_before: null };
  });
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();
  await flush();

  const row = rows(container)[0];
  assert.equal(row.querySelector('.agent-ui-approval'), null, 'no card once the approval is decided');
  assert.equal(row.querySelectorAll('[data-decision]').length, 0);
  assert.equal(row.querySelector('.memda-inbox-approval-state').textContent, 'sent');
  assert.equal(row.dataset.approvalState, 'sent');
});

test('a failed approval shows result_json.error, and a 409 shows Expired', async () => {
  const failedApi = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/approvals/') === 0) return approvalRow('failed', { result: { error: 'channel_not_found' } });
    return { items: [approvalItem()], next_before: null };
  });
  const failedContainer = document.createElement('div');
  MemdaInboxView.mount(failedContainer, makeCtx(failedApi));
  await flush();
  await flush();
  assert.equal(
    rows(failedContainer)[0].querySelector('.memda-inbox-approval-state').textContent,
    'failed — channel_not_found'
  );

  // The TTL lapsed between paint and click: the owner marked the row `expired`
  // before refusing, so the route answers 409 and the card retires.
  const expiredApi = fakeApi((method, apiPath) => {
    if (method === 'POST') {
      const error = new Error('approval_expired');
      error.status = 409;
      error.error = 'approval_expired';
      return Promise.reject(error);
    }
    if (apiPath.indexOf('/approvals/') === 0) return approvalRow('pending');
    return { items: [approvalItem()], next_before: null };
  });
  const expiredContainer = document.createElement('div');
  MemdaInboxView.mount(expiredContainer, makeCtx(expiredApi));
  await flush();
  await flush();

  const expiredRow = rows(expiredContainer)[0];
  const card = expiredRow.querySelector('.agent-ui-approval');
  const buttons = card.querySelectorAll('[data-decision]');
  buttons[2].click(); // Reject → also refused once the row is terminal
  await flush();
  await flush();

  assert.equal(expiredRow.querySelector('.memda-inbox-approval-state').textContent, 'Expired');
  assert.equal(expiredRow.dataset.approvalState, 'expired');
  for (const button of buttons) assert.equal(button.disabled, true);
});

test('the card detail is a bounded summary of the staged input', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/approvals/') === 0) {
      return approvalRow('pending', { envelope: { toolName: 'slack_send_message', input: { text: 'x'.repeat(500) } } });
    }
    return { items: [approvalItem()], next_before: null };
  });
  const container = document.createElement('div');
  MemdaInboxView.mount(container, makeCtx(api));
  await flush();
  await flush();

  const detail = rows(container)[0].querySelector('.agent-ui-approval-detail').textContent;
  assert.equal(detail.length, 200, 'the detail is capped at 200 characters');
  assert.equal(detail.endsWith('…'), true, 'the cut is visible');
});
