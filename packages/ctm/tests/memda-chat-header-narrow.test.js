'use strict';
// @test-inputs: ../public/css/memda.css
// The shared Chat view's thread header (public/js/memda/views/chat.js) gains the two on-demand
// controls of the one-row narrow header — 🔍 (`chat:search-toggle`) and ⋯ (`chat:more`) — and the
// kind badge stops repeating the title. BOTH surfaces get the identical DOM; what separates
// them is CSS only (`.md-chat-narrow`), which is why this file also pins the memda.css rules.
//
//   Exact attributes on both controls; the ⋯ popover is the EXISTING Rename/Pin/Archive
//          (same elements — no duplicates).
//   ⋯ opens the menu (class + aria-expanded); Pin/Archive work and close it; Rename keeps it
//          open until Save/cancel; Escape, an outside pointerdown and a thread switch close it; no
//          document listener survives unmount.
//   The kind badge is hidden when its label equals the title (case-insensitive), shown when it
//          differs.
//   🔍 toggles `.md-chat-search-open` on the chat root, mirrors aria-pressed and focuses the
//          conversation's `#md-chat-search`.
//
// The view is driven through the same DOM shim as tests/memda-chat-view.test.js. The shim's document
// has no event target, so this file installs a minimal one (chat.js binds its document handlers only
// when `document.addEventListener` is a function — the guard the shell already uses).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

// ── a document event target for the shim ────────────────────────────────────
const docListeners = { keydown: [], pointerdown: [] };

function resetDocumentEvents() {
  docListeners.keydown.length = 0;
  docListeners.pointerdown.length = 0;
}

document.addEventListener = (type, listener) => {
  (docListeners[type] || (docListeners[type] = [])).push(listener);
};
document.removeEventListener = (type, listener) => {
  docListeners[type] = (docListeners[type] || []).filter((entry) => entry !== listener);
};

function listenerCount() {
  return { keydown: docListeners.keydown.length, pointerdown: docListeners.pointerdown.length };
}

function fireDocument(type, event) {
  for (const listener of (docListeners[type] || []).slice()) listener(Object.assign({ type }, event));
}

const MemdaChatView = require('../public/js/memda/views/chat.js');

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
  return {
    api,
    signal: options.signal,
    surface: 'desktop',
    params: options.params || {},
    isCurrent() { return true; },
    navigate() {},
    refreshBadges() {},
  };
}

// The conversation renderer stand-in grows the one node this file needs to reach: the search bar with
// its `#md-chat-search` input (chat-conversation.js, FROZEN — the view must find it at click time).
// `focus` is recorded so "🔍 focuses the input" is observable.
let searchInputs = [];

function installRenderer() {
  searchInputs = [];
  globalThis.MemdaChatConversation = {
    mount(pane, ctx, threadId) {
      pane.dataset.memdaThreadId = threadId;
      const bar = document.createElement('div');
      bar.className = 'md-chat-search-bar';
      const input = document.createElement('input');
      input.type = 'search';
      input.className = 'md-chat-search-input';
      input.id = 'md-chat-search';
      input.setAttribute('id', 'md-chat-search');
      input.focused = 0;
      input.focus = function focus() { input.focused += 1; };
      bar.appendChild(input);
      pane.appendChild(bar);
      searchInputs.push(input);
      return { unmount() { pane.removeChild(bar); } };
    },
  };
  return searchInputs;
}

function uninstallRenderer() {
  delete globalThis.MemdaChatConversation;
}

function mountChat(api) {
  const container = document.createElement('div');
  const handle = MemdaChatView.mount(container, makeCtx(api));
  return { container, handle };
}

function header(container) { return container.querySelector('.md-chat-header'); }
function chatRoot(container) { return container.querySelector('.memda-chat'); }
function actionsOpen(container) { return header(container).classList.contains('md-chat-actions-open'); }
function searchToggle(container) { return container.querySelector('.md-chat-search-toggle'); }
function moreBtn(container) { return container.querySelector('.md-chat-more'); }
function action(container, name) { return container.querySelector('[data-memda-chat-action="' + name + '"]'); }

// ── The two controls, and the action set they sit beside ─────────────

test('the header carries 🔍 and ⋯ with the exact attributes, in the documented order', async () => {
  installRenderer();
  try {
    const api = fakeApi(() => ({ threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] }));
    const { container } = mountChat(api);
    await flush();

    const search = searchToggle(container);
    assert.ok(search, 'the search toggle exists');
    assert.equal(search.tagName, 'button');
    // `type` is set as an IDL property (as every other button in this view is);
    // the shim does not reflect properties into attributes, a browser does.
    assert.equal(search.type, 'button');
    assert.equal(search.getAttribute('data-memda-action'), 'chat:search-toggle');
    assert.equal(search.dataset.memdaAction, 'chat:search-toggle');
    assert.equal(search.getAttribute('aria-label'), 'Search this chat');
    assert.equal(search.getAttribute('aria-pressed'), 'false');
    assert.equal(search.textContent, '🔍');

    const more = moreBtn(container);
    assert.ok(more, 'the ⋯ control exists');
    assert.equal(more.tagName, 'button');
    assert.equal(more.type, 'button');
    assert.equal(more.getAttribute('data-memda-action'), 'chat:more');
    assert.equal(more.dataset.memdaAction, 'chat:more');
    assert.equal(more.getAttribute('aria-label'), 'Thread actions');
    assert.equal(more.getAttribute('aria-haspopup'), 'menu');
    assert.equal(more.getAttribute('aria-expanded'), 'false');
    assert.equal(more.textContent, '⋯');

    // The existing drawer toggle keeps its text (parity + tests) and gains the
    // accessible name the ☰ glyph alone would lose.
    const drawer = container.querySelector('.md-chat-drawer-toggle');
    assert.equal(drawer.textContent, 'Threads');
    assert.equal(drawer.getAttribute('aria-label'), 'Threads');

    // order: drawer, title, kind, 🔍, ⋯, then the existing actions row.
    assert.deepEqual(header(container).children.slice(0, 6)
      .map((child) => child.className), [
      'md-chat-drawer-toggle', 'md-chat-title', 'md-chat-kind',
      'md-chat-search-toggle', 'md-chat-more', 'md-chat-header-actions',
    ]);
  } finally {
    uninstallRenderer();
  }
});

test('Rename/Pin/Archive are the same single elements — the popover duplicates nothing', async () => {
  installRenderer();
  try {
    const api = fakeApi(() => ({ threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] }));
    const { container } = mountChat(api);
    await flush();

    for (const name of ['rename', 'pin', 'archive', 'rename-save']) {
      assert.equal(container.querySelectorAll('[data-memda-chat-action="' + name + '"]').length, 1,
        'exactly one ' + name + ' control — the popover re-parents nothing');
      assert.ok(action(container, name).parentNode === container.querySelector('.md-chat-header-actions'),
        name + ' lives in .md-chat-header-actions (the popover on narrow, inline on wide)');
    }
    assert.equal(container.querySelectorAll('[data-memda-action="chat:search-toggle"]').length, 1);
    assert.equal(container.querySelectorAll('[data-memda-action="chat:more"]').length, 1);
  } finally {
    uninstallRenderer();
  }
});

// ── 🔍 shows the tool row ────────────────────────────────────────────

test('🔍 toggles md-chat-search-open on the chat root, mirrors aria-pressed, focuses the input', async () => {
  const inputs = installRenderer();
  try {
    const api = fakeApi(() => ({ threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] }));
    const { container } = mountChat(api);
    await flush();

    const root = chatRoot(container);
    const toggle = searchToggle(container);
    assert.equal(root.classList.contains('md-chat-search-open'), false, 'the tool row starts hidden (narrow CSS)');
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');

    toggle.onclick();
    assert.equal(root.classList.contains('md-chat-search-open'), true, '🔍 opens the tool row');
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(inputs[0].focused, 1, 'and puts the caret in the conversation search field');

    toggle.onclick();
    assert.equal(root.classList.contains('md-chat-search-open'), false, '🔍 again closes it');
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(inputs[0].focused, 1, 'closing does not steal focus');
  } finally {
    uninstallRenderer();
  }
});

// ── The ⋯ popover ────────────────────────────────────────────────────

test('⋯ toggles md-chat-actions-open on the header and mirrors aria-expanded', async () => {
  installRenderer();
  try {
    const api = fakeApi(() => ({ threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] }));
    const { container } = mountChat(api);
    await flush();

    const more = moreBtn(container);
    assert.equal(actionsOpen(container), false);
    more.onclick();
    assert.equal(actionsOpen(container), true, '⋯ opens the menu');
    assert.equal(more.getAttribute('aria-expanded'), 'true');
    more.onclick();
    assert.equal(actionsOpen(container), false, '⋯ again closes it');
    assert.equal(more.getAttribute('aria-expanded'), 'false');
  } finally {
    uninstallRenderer();
  }
});

test('Pin/Archive still PATCH and close the menu; Rename keeps it open until Save', async () => {
  installRenderer();
  try {
    const api = fakeApi((method, apiPath, body) => {
      if (apiPath === MemdaChatView.LIST_QUERY) {
        return { threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] };
      }
      const patch = body || {};
      return {
        thread: thread({
          id: 'chat-a',
          title: patch.title || 'Alpha',
          pinned: patch.pinned,
          archived: !!patch.archived,
        }),
      };
    });
    const { container } = mountChat(api);
    await flush();

    container.querySelectorAll('.md-chat-thread')
      .find((row) => row.dataset.memdaThreadId === 'chat-a').onclick();
    await flush();
    const lastPatch = () => api.calls.filter((call) => call.method === 'PATCH').pop();

    // Rename is the one that keeps the popover open: its inline input and Save
    // render INSIDE the menu, so closing on the Rename click would hide them.
    moreBtn(container).onclick();
    action(container, 'rename').onclick();
    assert.equal(actionsOpen(container), true, 'Rename keeps the popover open');
    assert.equal(action(container, 'rename').hidden, true, 'Rename hands the row to the input');
    const input = container.querySelector('.md-chat-rename-input');
    const save = action(container, 'rename-save');
    assert.equal(input.hidden, false);
    assert.equal(save.hidden, false);

    input.value = 'Renamed';
    save.onclick();
    await flush();
    assert.equal(lastPatch().path, '/chat/threads/chat-a');
    assert.deepEqual(lastPatch().body, { title: 'Renamed' });
    assert.equal(actionsOpen(container), false, 'Save closes the popover');
    assert.equal(moreBtn(container).getAttribute('aria-expanded'), 'false');

    moreBtn(container).onclick();
    action(container, 'pin').onclick();
    await flush();
    assert.deepEqual(lastPatch().body, { pinned: true });
    assert.equal(actionsOpen(container), false, 'Pin closes the popover behind it');
    assert.equal(moreBtn(container).getAttribute('aria-expanded'), 'false');

    moreBtn(container).onclick();
    action(container, 'archive').onclick();
    await flush();
    assert.deepEqual(lastPatch().body, { archived: true });
    assert.equal(actionsOpen(container), false, 'Archive closes it too');
  } finally {
    uninstallRenderer();
  }
});

test('Escape and an outside pointerdown close the popover', async () => {
  installRenderer();
  try {
    resetDocumentEvents();
    const api = fakeApi(() => ({ threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] }));
    const { container } = mountChat(api);
    await flush();
    assert.deepEqual(listenerCount(), { keydown: 1, pointerdown: 1 }, 'the two document close paths are bound');

    moreBtn(container).onclick();
    assert.equal(actionsOpen(container), true);
    fireDocument('keydown', { key: 'Escape' });
    assert.equal(actionsOpen(container), false, 'Escape closes the popover');
    assert.equal(moreBtn(container).getAttribute('aria-expanded'), 'false');

    moreBtn(container).onclick();
    assert.equal(actionsOpen(container), true);
    // An unrelated key does not close it.
    fireDocument('keydown', { key: 'a' });
    assert.equal(actionsOpen(container), true);

    // A tap inside the header (e.g. the title) must NOT close it…
    fireDocument('pointerdown', { target: container.querySelector('.md-chat-title') });
    assert.equal(actionsOpen(container), true, 'a pointerdown inside the header leaves it open');
    // …while anywhere else does.
    fireDocument('pointerdown', { target: container.querySelector('.md-chat-conversation') });
    assert.equal(actionsOpen(container), false, 'an outside pointerdown closes it');
  } finally {
    uninstallRenderer();
  }
});

test('unmount removes both document listeners (no leak)', async () => {
  installRenderer();
  try {
    resetDocumentEvents();
    const api = fakeApi(() => ({ threads: [HOME] }));
    const { container, handle } = mountChat(api);
    await flush();
    assert.deepEqual(listenerCount(), { keydown: 1, pointerdown: 1 });

    moreBtn(container).onclick();
    assert.equal(actionsOpen(container), true);
    handle.unmount();
    assert.deepEqual(listenerCount(), { keydown: 0, pointerdown: 0 }, 'nothing survives the view');

    // A stale handler would have closed a header nobody owns any more; with the
    // listeners gone the dispatch is a no-op.
    fireDocument('keydown', { key: 'Escape' });
    assert.equal(actionsOpen(container), true);
  } finally {
    uninstallRenderer();
  }
});

test('switching threads closes the popover', async () => {
  installRenderer();
  try {
    const api = fakeApi(() => ({ threads: [HOME, thread({ id: 'chat-a', title: 'Alpha', updated_at_ms: 500 })] }));
    const { container } = mountChat(api);
    await flush();

    moreBtn(container).onclick();
    assert.equal(actionsOpen(container), true, 'opened over Home');

    container.querySelectorAll('.md-chat-thread')
      .find((row) => row.dataset.memdaThreadId === 'chat-a').onclick();
    await flush();
    assert.equal(container.querySelector('.md-chat-conversation').dataset.memdaThreadId, 'chat-a');
    assert.equal(actionsOpen(container), false, 'the menu belongs to the thread it was opened over');
    assert.equal(moreBtn(container).getAttribute('aria-expanded'), 'false');
  } finally {
    uninstallRenderer();
  }
});

// ── The kind badge only when it adds information ────────────────

test('the kind badge is hidden when it repeats the title, shown when it differs', async () => {
  installRenderer();
  try {
    const api = fakeApi(() => ({
      threads: [
        HOME,
        thread({ id: 'chat-lower', title: 'chat', kind: 'chat', updated_at_ms: 700 }),
        thread({ id: 'chat-alpha', title: 'Alpha', kind: 'chat', updated_at_ms: 600 }),
        thread({ id: 'review-ctm-1', title: 'Notes', kind: 'review', updated_at_ms: 500 }),
      ],
    }));
    const { container } = mountChat(api);
    await flush();

    const kind = container.querySelector('.md-chat-kind');
    assert.equal(container.querySelector('.md-chat-title').textContent, 'Home');
    assert.equal(kind.textContent, 'Home', 'the label is still rendered (parity/tests)…');
    assert.equal(kind.hidden, true, '…but the badge hides: it would say "Home" twice');

    container.querySelectorAll('.md-chat-thread')
      .find((row) => row.dataset.memdaThreadId === 'chat-lower').onclick();
    await flush();
    assert.equal(kind.hidden, true, 'the comparison is case-insensitive');

    container.querySelectorAll('.md-chat-thread')
      .find((row) => row.dataset.memdaThreadId === 'chat-alpha').onclick();
    await flush();
    assert.equal(kind.textContent, 'Chat');
    assert.equal(kind.hidden, false, 'a kind that differs still shows');

    container.querySelectorAll('.md-chat-thread')
      .find((row) => row.dataset.memdaThreadId === 'review-ctm-1').onclick();
    await flush();
    assert.equal(kind.textContent, 'Review');
    assert.equal(kind.hidden, false);
  } finally {
    uninstallRenderer();
  }
});

// ── The narrow-only CSS ───────────────────────────────────────────
//
// Same brace walker as tests/phone-memda-css-repairs.test.js: enough of a parser
// for this flat, hand-written stylesheet.

const RAW_MEMDA_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'memda.css'), 'utf8');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

const MEMDA_CSS = stripComments(RAW_MEMDA_CSS);

function rules(css) {
  const text = stripComments(css);
  const out = [];
  const stack = [];
  let buffer = '';
  let bufferStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      stack.push({ header: buffer.trim(), isAt: buffer.trim().startsWith('@'), bodyStart: i + 1 });
      buffer = '';
      bufferStart = i + 1;
    } else if (ch === '}' || ch === ';') {
      if (ch === '}' && stack.length) {
        const popped = stack.pop();
        if (!popped.isAt) {
          out.push({ selector: popped.header, body: text.slice(popped.bodyStart, i) });
        }
      }
      buffer = '';
      bufferStart = i + 1;
    } else {
      buffer += ch;
    }
    void bufferStart;
  }
  return out;
}

const MEMDA_RULES = rules(RAW_MEMDA_CSS);

function rulesFor(compound) {
  return MEMDA_RULES.filter((rule) => rule.selector.split(',').map((part) => part.trim()).includes(compound));
}

function decl(body, prop) {
  const re = new RegExp('(?:^|;)\\s*' + prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:\\s*([^;]+)', 'm');
  const match = re.exec(body);
  return match ? match[1].trim() : null;
}

test('🔍 and ⋯ are display:none by default — the wide header keeps its inline actions', () => {
  for (const cls of ['.md-chat-search-toggle', '.md-chat-more']) {
    const found = rulesFor(cls);
    assert.equal(found.length, 1, cls + ' is declared exactly once at the top level');
    assert.equal(decl(found[0].body, 'display'), 'none', cls + ' is hidden by default (wide)');
  }
});

test('the narrow header is one nowrap row at ≤ 48 px with an ellipsised title', () => {
  const head = rulesFor('.md-chat-narrow .md-chat-header');
  assert.equal(head.length, 1, 'exactly one narrow header rule');
  assert.equal(decl(head[0].body, 'flex-wrap'), 'nowrap');
  assert.equal(decl(head[0].body, 'position'), 'relative', 'the ⋯ popover anchors to it');
  assert.equal(decl(head[0].body, 'max-height'), '48px');

  const title = rulesFor('.md-chat-narrow .md-chat-title');
  assert.equal(title.length, 1);
  assert.equal(decl(title[0].body, 'overflow'), 'hidden');
  assert.equal(decl(title[0].body, 'text-overflow'), 'ellipsis');
  assert.equal(decl(title[0].body, 'white-space'), 'nowrap');
  assert.equal(decl(title[0].body, 'min-width'), '0');

  // The three glyph controls are 44 x 44 tap targets in narrow.
  for (const cls of ['.md-chat-narrow .md-chat-drawer-toggle', '.md-chat-narrow .md-chat-search-toggle', '.md-chat-narrow .md-chat-more']) {
    const found = MEMDA_RULES.filter((rule) => rule.selector.split(',').map((part) => part.trim()).includes(cls));
    assert.ok(found.length >= 1, cls + ' has a narrow rule');
    const sized = found.find((rule) => decl(rule.body, 'width') === '44px');
    assert.ok(sized, cls + ' is a 44 x 44 target');
    assert.equal(decl(sized.body, 'height'), '44px');
  }
  // The drawer toggle swaps its label for the ☰ glyph in CSS only.
  const drawerGlyph = rulesFor('.md-chat-narrow .md-chat-drawer-toggle::before');
  assert.equal(drawerGlyph.length, 1, 'the ☰ glyph comes from ::before');
  assert.match(decl(drawerGlyph[0].body, 'content'), /2630/);
});

test('the actions row is the ⋯ popover — hidden unless .md-chat-actions-open', () => {
  const hidden = rulesFor('.md-chat-narrow .md-chat-header-actions');
  assert.equal(hidden.length, 1, 'exactly one narrow rule for the actions row');
  assert.equal(decl(hidden[0].body, 'display'), 'none', 'Rename/Pin/Archive are not displayed');

  const open = rulesFor('.md-chat-narrow .md-chat-header.md-chat-actions-open .md-chat-header-actions');
  assert.equal(open.length, 1);
  assert.equal(decl(open[0].body, 'display'), 'flex');
  assert.equal(decl(open[0].body, 'flex-direction'), 'column');
  assert.equal(decl(open[0].body, 'position'), 'absolute');
  assert.equal(decl(open[0].body, 'top'), '100%');
  assert.equal(decl(open[0].body, 'right'), '8px');
  assert.equal(decl(open[0].body, 'z-index'), '25');
  assert.match(decl(open[0].body, 'min-width'), /180px/);

  // A 44 px full-width row, and `[hidden]` (Rename ⇄ Save) still wins over it.
  const row = rulesFor('.md-chat-narrow .md-chat-header.md-chat-actions-open .md-chat-header-actions .md-chat-action');
  assert.equal(row.length, 1);
  assert.equal(decl(row[0].body, 'min-height'), '44px');
  assert.equal(decl(row[0].body, 'width'), '100%');
  assert.equal(decl(row[0].body, 'text-align'), 'left');
  const hiddenRow = MEMDA_RULES.filter((rule) => /\[hidden\]/.test(rule.selector)
    && rule.selector.indexOf('md-chat-actions-open') !== -1);
  assert.ok(hiddenRow.length >= 1, 'a [hidden] rule out-specifies the popover row rule');
  for (const rule of hiddenRow) assert.equal(decl(rule.body, 'display'), 'none');

  // Disabled actions stay visible but dimmed.
  const disabled = rulesFor('.md-chat-action:disabled');
  assert.equal(decl(disabled[0].body, 'opacity'), '0.4');
});

test('the narrow tool row is hidden unless open / query / Location is on', () => {
  const hidden = rulesFor('.md-chat-narrow .md-chat-search-bar');
  assert.equal(hidden.length, 1, 'exactly one narrow rule hides the bar');
  assert.equal(decl(hidden[0].body, 'display'), 'none');

  const SHOW = [
    '.md-chat-narrow.md-chat-search-open .md-chat-search-bar',
    '.md-chat-narrow .md-chat-search-bar:has(#md-chat-search:not(:placeholder-shown))',
    '.md-chat-narrow .md-chat-search-bar:has(.memda-btn.primary)',
  ];
  for (const selector of SHOW) {
    const found = rulesFor(selector);
    assert.equal(found.length, 1, selector + ' is declared once');
    assert.equal(decl(found[0].body, 'display'), 'flex',
      selector + ' restores the search bar\'s own display value (memda.css:1668)');
  }
});
