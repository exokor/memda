'use strict';

// The shell's ONE compact section switcher.
//
// The seven view buttons used to be a sideways-scrolling strip that clipped
// "Connections" at 390 px. The shell now renders ONE `button.memda-subnav-switch`
// as the first child of `.memda-subnav` on BOTH surfaces; CSS
// (`@container memda-shell (max-width: 599px)`, public/css/memda.css) hides it on
// a wide shell and collapses the strip into it on a narrow one. There is no
// `surface ===` branch anywhere: the DOM is identical on desktop and phone.
//
// This file pins the markup and the JS lifecycle (title, badge sum, open/close,
// listener cleanup) over tests/helpers/mr-dom-shim.js — the same DOM shim and
// mount approach as tests/memda-shell-generation.test.js and
// tests/memda-health-pill.test.js. The layout claims (row heights, hidden strip)
// are CSS and are checked in the browser by the render gate.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaShell = require('../public/js/memda/shell.js');

const VIEWS = [
  { id: 'chat', title: 'Chat' },
  { id: 'inbox', title: 'Inbox' },
  { id: 'jobs', title: 'Jobs' },
  { id: 'skills', title: 'Skills' },
  { id: 'memory', title: 'Memory' },
  { id: 'connections', title: 'Connections' },
  { id: 'system', title: 'System' },
];

function viewList(extra) {
  return VIEWS.map((v) => ({
    id: v.id,
    title: v.title,
    mount() { return { unmount() {} }; },
    ...(extra && extra[v.id] ? extra[v.id] : {}),
  }));
}

function mountShell(options) {
  const opts = options || {};
  const root = document.createElement('div');
  const shell = MemdaShell.create({
    root,
    api: opts.api || {},
    surface: opts.surface || 'desktop',
    views: opts.views || viewList(),
    initialView: opts.initialView || 'chat',
  });
  return { root, shell };
}

function subnavOf(root) { return root.querySelector('.memda-subnav'); }

// `.memda-subnav`'s switcher: the one child carrying the switch class. Deliberately
// found by class (not by position) so "is it first?" is a separate assertion.
function switchOf(root) {
  return subnavOf(root).children.filter((c) => c.classList.contains('memda-subnav-switch'))[0];
}

function switchBadgeOf(switchBtn) { return switchBtn.querySelector('.memda-subnav-badge'); }

// The shim's `document` has no event API; the shell binds its two closers on
// `document` when the host provides one. These spies record add/remove pairs and
// let a test dispatch into the registered listeners.
function installDocumentListeners() {
  const added = [];
  const removed = [];
  const listeners = new Map();
  const previousAdd = document.addEventListener;
  const previousRemove = document.removeEventListener;
  document.addEventListener = (type, fn) => {
    added.push(fn);
    const list = listeners.get(type) || [];
    list.push(fn);
    listeners.set(type, list);
  };
  document.removeEventListener = (type, fn) => {
    removed.push(fn);
    const list = listeners.get(type) || [];
    const at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  };
  return {
    added,
    removed,
    listenerCount() { let n = 0; listeners.forEach((list) => { n += list.length; }); return n; },
    fire(type, event) { for (const fn of (listeners.get(type) || []).slice()) fn(event); },
    restore() {
      document.addEventListener = previousAdd;
      document.removeEventListener = previousRemove;
    },
  };
}

// ── The markup ───────────────────────────────────────────────────────

test('the switcher is the FIRST child of .memda-subnav, exactly once', () => {
  const { root } = mountShell();
  const subnav = subnavOf(root);
  const switchBtn = switchOf(root);

  assert.ok(switchBtn, 'the switcher exists');
  assert.equal(subnav.children.filter((c) => c.classList.contains('memda-subnav-switch')).length, 1,
    'exactly one switcher');
  assert.equal(subnav.children[0], switchBtn, 'the switcher is the first child of .memda-subnav');

  // The seven view buttons are still there, after it — and the switcher is NOT one
  // of them (tests and the parity contract count `[data-memda-view]` buttons).
  assert.deepEqual(
    subnav.children.slice(1).filter((c) => c.classList.contains('memda-subnav-btn')).map((c) => c.dataset.memdaView),
    VIEWS.map((v) => v.id),
    'the seven view buttons follow the switcher, in nav order');
  assert.equal(root.querySelectorAll('[data-memda-view]').length, VIEWS.length,
    'the switcher carries no data-memda-view, so the view-button count is unchanged');
  assert.equal(switchBtn.getAttribute('data-memda-view'), null);
  assert.equal(switchBtn.dataset.memdaView, undefined);
});

test('the sub-nav’s action list is the switcher, then one action per view', () => {
  // The markup gives the switcher `data-memda-action="nav:menu"`, and it is the
  // sub-nav's first child, so `nav:menu` is the FIRST action in document order.
  // tests/memda-shell-parity.test.js:346 pins the opposite order
  // (`memdaActions(root).slice(0, VIEWS.length) === VIEWS.map(…)`) and therefore
  // has to move by one — it is a one-line, strictly-more-precise update, not a
  // weakening.
  const { root } = mountShell();
  const actions = root.querySelectorAll('[data-memda-action]')
    .map((n) => n.getAttribute('data-memda-action'));
  assert.deepEqual(actions, ['nav:menu'].concat(VIEWS.map((v) => 'nav:' + v.id)),
    'the switcher adds exactly one action, ahead of the seven view actions');
});

test('the switcher markup matches the spec (action, aria, title/badge/caret)', () => {
  const { root } = mountShell();
  const switchBtn = switchOf(root);

  assert.equal(switchBtn.tagName, 'button');
  assert.equal(switchBtn.type, 'button');
  assert.equal(switchBtn.className, 'memda-subnav-switch');
  assert.equal(switchBtn.getAttribute('data-memda-action'), 'nav:menu');
  assert.equal(switchBtn.dataset.memdaAction, 'nav:menu');
  assert.equal(switchBtn.getAttribute('aria-haspopup'), 'menu');
  assert.equal(switchBtn.getAttribute('aria-expanded'), 'false', 'closed until pressed');

  const title = switchBtn.querySelector('.memda-subnav-switch-title');
  assert.ok(title, 'the current view title is a labelled span');
  assert.equal(title.textContent, 'Chat', 'the initial view (chat) is named');

  const badge = switchBadgeOf(switchBtn);
  assert.ok(badge, 'the badge reuses the view buttons’ badge class');
  assert.equal(badge.className, 'memda-subnav-badge');
  assert.equal(badge.hidden, true, 'nothing to badge at 0');

  const caret = switchBtn.querySelector('.memda-subnav-switch-caret');
  assert.ok(caret);
  assert.equal(caret.getAttribute('aria-hidden'), 'true');
  assert.equal(caret.textContent, '▾');
});

test('the switcher is identical on the desktop and phone surfaces (no surface branch)', () => {
  const desktop = mountShell({ surface: 'desktop' });
  const phone = mountShell({ surface: 'phone' });
  assert.equal(switchOf(phone.root).outerHTML, switchOf(desktop.root).outerHTML,
    'the same switcher ships to both surfaces — only CSS differs');
  assert.equal(subnavOf(phone.root).outerHTML, subnavOf(desktop.root).outerHTML,
    'the whole sub-nav is identical on both surfaces');
});

// ── Title + badge sum ────────────────────────────────────────────────

test('the switcher title follows show()', () => {
  const { root, shell } = mountShell();
  const titleOf = () => switchOf(root).querySelector('.memda-subnav-switch-title').textContent;
  assert.equal(titleOf(), 'Chat');

  shell.show('inbox');
  assert.equal(titleOf(), 'Inbox', 'the title is the current view’s title');
  shell.show('connections');
  assert.equal(titleOf(), 'Connections');
  shell.show('system');
  assert.equal(titleOf(), 'System');
});

test('the switcher badge is the SUM of the OTHER views’ badges, and is absent at 0', () => {
  const { root, shell } = mountShell();
  const badgeOf = () => switchBadgeOf(switchOf(root));

  assert.equal(badgeOf().hidden, true, 'no badges → nothing shown');
  assert.equal(badgeOf().textContent, '');

  shell.setBadge('chat', 1);
  shell.setBadge('inbox', 3);
  shell.setBadge('jobs', 4);

  // Current view is chat: its own count is the title's job, so it is excluded.
  assert.equal(badgeOf().hidden, false);
  assert.equal(badgeOf().textContent, '7', 'inbox 3 + jobs 4, chat 1 excluded');

  shell.show('inbox');
  assert.equal(badgeOf().textContent, '5', 'chat 1 + jobs 4, the now-current inbox excluded');

  // Zeroing every other view hides the badge again.
  shell.setBadge('chat', 0);
  shell.setBadge('jobs', 0);
  assert.equal(badgeOf().hidden, true, 'sum 0 → hidden');
  assert.equal(badgeOf().textContent, '');
});

test('refreshBadges() feeds the switcher badge from the views’ own badge() probes', async () => {
  const { root, shell } = mountShell({
    views: viewList({
      inbox: { badge: () => 2 },
      jobs: { badge: () => 3 },
    }),
  });
  await shell.refreshBadges();
  const badge = switchBadgeOf(switchOf(root));
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '5', 'inbox 2 + jobs 3 (chat is current and carries none)');
});

// ── The open/close lifecycle ────────────────────────────────────────

test('clicking the switcher toggles is-open and aria-expanded', () => {
  const { root } = mountShell();
  const subnav = subnavOf(root);
  const switchBtn = switchOf(root);

  assert.equal(subnav.classList.contains('is-open'), false);
  switchBtn.onclick();
  assert.equal(subnav.classList.contains('is-open'), true, 'pressed → the list is open');
  assert.equal(switchBtn.getAttribute('aria-expanded'), 'true', 'aria-expanded tracks it');
  switchBtn.onclick();
  assert.equal(subnav.classList.contains('is-open'), false, 'pressed again → closed');
  assert.equal(switchBtn.getAttribute('aria-expanded'), 'false');
});

test('picking a view runs show() and closes the list', () => {
  const { root, shell } = mountShell();
  const subnav = subnavOf(root);
  switchOf(root).onclick();
  assert.equal(subnav.classList.contains('is-open'), true);

  const inboxBtn = subnav.children.filter((c) => c.dataset.memdaView === 'inbox')[0];
  inboxBtn.onclick();
  assert.deepEqual(shell.current(), { viewId: 'inbox', params: {} }, 'Inbox mounted');
  assert.equal(subnav.classList.contains('is-open'), false, 'and the list closed');
  assert.equal(switchOf(root).getAttribute('aria-expanded'), 'false');
});

test('show() from any path closes the list', () => {
  const { root, shell } = mountShell();
  const subnav = subnavOf(root);
  switchOf(root).onclick();
  assert.equal(subnav.classList.contains('is-open'), true);
  shell.show('jobs');
  assert.equal(subnav.classList.contains('is-open'), false, 'a programmatic show() closes it too');
  assert.equal(switchOf(root).getAttribute('aria-expanded'), 'false');
});

test('Escape closes the list; a pointerdown outside closes it; one inside does not', () => {
  const spies = installDocumentListeners();
  try {
    const { root } = mountShell();
    const subnav = subnavOf(root);
    const switchBtn = switchOf(root);

    assert.equal(spies.added.length, 2, 'two document listeners are bound (keydown, pointerdown)');

    // Escape only matters while open.
    subnav.classList.add('is-open');
    switchBtn.setAttribute('aria-expanded', 'true');
    spies.fire('keydown', { type: 'keydown', key: 'Escape' });
    assert.equal(subnav.classList.contains('is-open'), false, 'Escape closes the list');
    assert.equal(switchBtn.getAttribute('aria-expanded'), 'false');

    // A keydown that is not Escape leaves it open.
    switchBtn.onclick();
    spies.fire('keydown', { type: 'keydown', key: 'a' });
    assert.equal(subnav.classList.contains('is-open'), true, 'other keys do not close it');

    // A pointerdown inside the sub-nav keeps it open…
    const viewBtn = subnav.children.filter((c) => c.dataset.memdaView === 'inbox')[0];
    spies.fire('pointerdown', { type: 'pointerdown', target: viewBtn });
    assert.equal(subnav.classList.contains('is-open'), true, 'a tap inside the sub-nav does not close it');

    // …and one outside closes it.
    spies.fire('pointerdown', { type: 'pointerdown', target: document.createElement('div') });
    assert.equal(subnav.classList.contains('is-open'), false, 'a tap outside closes the list');
    assert.equal(switchBtn.getAttribute('aria-expanded'), 'false');
  } finally {
    spies.restore();
  }
});

test('destroy() removes every document listener (no leaks)', () => {
  const spies = installDocumentListeners();
  try {
    const { root, shell } = mountShell();
    const subnav = subnavOf(root);
    switchOf(root).onclick();
    assert.equal(subnav.classList.contains('is-open'), true);

    const added = spies.added.slice();
    assert.equal(added.length, 2);
    shell.destroy();

    assert.deepEqual(spies.removed, added, 'each bound listener was removed, by identity');
    assert.equal(spies.listenerCount(), 0, 'no listener survives the shell');
  } finally {
    spies.restore();
  }
});

test('the switcher title never renders markup (textContent only)', () => {
  const { root, shell } = mountShell({
    views: viewList({
      jobs: { title: '<img src=x onerror="alert(1)">' },
    }),
  });
  shell.show('jobs');
  const title = switchOf(root).querySelector('.memda-subnav-switch-title');
  assert.equal(title.textContent, '<img src=x onerror="alert(1)">', 'the raw string is the text');
  assert.equal((title.children || []).length, 0, 'and it became no element');
  assert.doesNotMatch(subnavOf(root).outerHTML, /<img\s+src=x/, 'no element was injected');
});
