'use strict';

// The Setup -> "Mac permissions"
// tab's copy is pinned verbatim, and the row renderer only ever shows a registry row id.
//
// Tier: unit. The module is a classic script that publishes window.MacPermissions and also
// module.exports (the setup-egress.js idiom), so this file requires it directly. jsdom is not
// installed, so the DOM half runs against a minimal stand-in that implements exactly the surface
// buildRow() touches (createElement/appendChild/setAttribute/addEventListener/style).
//
// The browser behaviour end to end (render, poll, open, dismiss, auto-open) is the e2e file
// tests-e2e/mac-permissions-wizard.test.js; this file pins the strings and the decisions.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MacPermissions = require('../public/js/setup-mac-permissions');
const COPY = MacPermissions.MAC_PERMISSIONS_COPY;
const { PERMISSION_IDS } = require('@memda/shared/macos-permissions');

const CTM_ROOT = path.join(__dirname, '..');
const INDEX_SOURCE = fs.readFileSync(path.join(CTM_ROOT, 'public', 'index.html'), 'utf8');
const SETUP_SOURCE = fs.readFileSync(path.join(CTM_ROOT, 'public', 'js', 'setup.js'), 'utf8');

// --- a minimal DOM: createElement/appendChild/setAttribute/addEventListener/style ------------------

function fakeEl(tag) {
  const node = {
    tagName: String(tag || '').toUpperCase(),
    id: '',
    className: '',
    type: '',
    title: '',
    textContent: '',
    style: {},
    children: [],
    handlers: {},
    attributes: {},
    setAttribute(name, value) { node.attributes[name] = String(value); },
    getAttribute(name) { return name in node.attributes ? node.attributes[name] : null; },
    appendChild(child) { node.children.push(child); child.parentNode = node; return child; },
    addEventListener(type, handler) { (node.handlers[type] = node.handlers[type] || []).push(handler); },
    querySelector(selector) { return findSelector(node, selector); },
    remove() {
      if (!node.parentNode) return;
      const list = node.parentNode.children;
      const i = list.indexOf(node);
      if (i >= 0) list.splice(i, 1);
      node.parentNode = undefined;
    },
  };
  return node;
}

// The two selectors the module actually uses: [data-perm-inline] and a class/tag-free attribute read.
function findSelector(node, selector) {
  const inline = selector.match(/^\[data-([a-z-]+)\]$/);
  for (const child of node.children || []) {
    if (inline && child.attributes && child.attributes[`data-${inline[1]}`] !== undefined) return child;
    const nested = findSelector(child, selector);
    if (nested) return nested;
  }
  return null;
}

function textOf(node) {
  if (!node) return '';
  let text = node.textContent || '';
  for (const child of node.children || []) text += textOf(child);
  return text;
}

function fakeRoot() {
  return { document: { createElement: fakeEl } };
}

// A window stand-in for the launcher card: createElement, a per-instance localStorage and a
// clipboard that records what was written. No getSelection, so the ⌘C fallback path is skipped.
function fakeWindow() {
  const store = new Map();
  return {
    document: { createElement: fakeEl },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    navigator: { clipboard: { writeText: (text) => { store.set('__copied', String(text)); return Promise.resolve(); } } },
    __store: store,
  };
}

function walkFind(node, predicate) {
  for (const child of node.children || []) {
    if (predicate(child)) return child;
    const nested = walkFind(child, predicate);
    if (nested) return nested;
  }
  return null;
}

function findClass(node, className) {
  return walkFind(node, (c) => c.className === className);
}

function findAction(node, action) {
  return walkFind(node, (c) => c.attributes && c.attributes['data-perm-action'] === action);
}

const ROW = (id, extra) => Object.assign({
  id, label: id, status: 'denied', required: true, canRequest: false,
  unlocks: 'server-said', guidance: '', paneUrls: [], evidence: {}, checkedAt: '2026-12-05T00:00:00.000Z',
}, extra || {});

describe('MAC_PERMISSIONS_COPY holds the brief literals', () => {
  it('headers, identity format and tier note match verbatim', () => {
    assert.equal(COPY.headerBundle, 'Memda runs as Memda in System Settings. Turn on only the rows below; each one says what it unlocks. Nothing here changes on its own — you stay in control.');
    assert.equal(COPY.headerPath, 'Memda currently appears in System Settings as the program shown below. Turn on only the rows below; each one says what it unlocks. Nothing here changes on its own — you stay in control.');
    assert.equal(COPY.identityFormat, '{clientId} · {teamId} · {path}');
    assert.equal(COPY.localTeamId, 'local');
    assert.equal(COPY.tier3Note, 'This copy of Memda is signed locally; after a Memda shell update you may be asked once more.');
  });

  it('row descriptions match verbatim (including the shared calendar sentence)', () => {
    assert.equal(COPY.rows.fda, 'Lets Memda read your Messages history and sessions on Dropbox or network drives. macOS has no \'Allow\' button for this one: open the list, then switch Memda on. If Memda isn\'t in the list, add it with the steps below.');
    assert.equal(COPY.rows.screen, 'Lets the Cmd-Shift-S screenshot capture your screen. Click Allow when macOS asks; if you said no before, switch Memda on in Screen & System Audio Recording.');
    assert.equal(COPY.rows.automation_messages, 'Lets Memda send and relay iMessages through the Messages app.');
    const calendar = 'Lets Memda read your calendar and create events and reminders.';
    assert.equal(COPY.rows.calendars, calendar);
    assert.equal(COPY.rows.automation_calendar, calendar);
    assert.equal(COPY.rows.automation_reminders, calendar);
    assert.equal(COPY.rows.notifications, 'Lets Memda show alerts (for example when Messages access is lost).');
  });

  it('legacy, done, status, tooltip and button strings match verbatim', () => {
    assert.equal(COPY.legacy, 'These older entries are from earlier installs (they all say \'node\'). They no longer do anything for Memda; you can switch them off or remove them with \'−\'.');
    assert.equal(COPY.done, 'All set. If a permission is ever lost (for example after a macOS update), Memda will tell you here.');
    assert.equal(COPY.optionalHeading, 'Optional');
    assert.equal(COPY.status.granted, 'On');
    assert.equal(COPY.status.off, 'Off');
    assert.equal(COPY.status.unavailable, 'Not checkable yet');
    assert.equal(COPY.status.unknown, 'Unknown');
    assert.equal(COPY.unavailableTooltip, 'This check needs the Memda app helper, which ships with the Memda.app update.');
    assert.equal(COPY.buttons.openFda, 'Open Full Disk Access');
    assert.equal(COPY.buttons.ask, 'Ask macOS');
    assert.equal(COPY.buttons.openSettings, 'Open settings');
    assert.equal(COPY.buttons.dismiss, 'Dismiss');
  });

  it('the new FDA-button copy matches verbatim', () => {
    assert.equal(COPY.buttons.copyPath, 'Copy path');
    assert.equal(COPY.buttons.reveal, 'Show in Finder');
    assert.equal(COPY.copied, 'Copied');
    assert.equal(COPY.copyFallback, 'Press ⌘C to copy');
    assert.equal(COPY.fdaAddLabel, 'Add this program to Full Disk Access:');
    assert.equal(COPY.openFailed, 'System Settings did not open. Open it yourself: System Settings → Privacy & Security → Full Disk Access.');
    assert.equal(COPY.legacySummary, 'Older ‘node’ entries you can remove ({count})');
    assert.deepEqual(COPY.fdaSteps, [
      'Click + under the list.',
      'Press ⌘⇧G, paste the path, press Return.',
      'Turn it on.',
    ]);
  });

  it('loss sentences match verbatim', () => {
    assert.equal(COPY.loss.revoked_or_reset, '{label} for Memda was turned off.');
    assert.equal(COPY.loss.identity_changed, 'Memda\'s signature changed, so macOS treats it as new. Turn Memda on again in {label}.');
    assert.equal(COPY.loss.cutover, 'Memda now appears as Memda in System Settings. Turn it on once in Full Disk Access; the old \'node\' entries can be removed.');
  });

  it('the copy object is frozen', () => {
    assert.equal(Object.isFrozen(COPY), true);
    assert.throws(() => { COPY.headerBundle = 'changed'; }, TypeError);
  });
});

describe('status chips, identity line and loss text', () => {
  it('maps every probe status to its chip word', () => {
    assert.equal(MacPermissions.statusChipText('granted'), 'On');
    assert.equal(MacPermissions.statusChipText('denied'), 'Off');
    assert.equal(MacPermissions.statusChipText('not_determined'), 'Off');
    assert.equal(MacPermissions.statusChipText('unavailable'), 'Not checkable yet');
    assert.equal(MacPermissions.statusChipText('unknown'), 'Unknown');
    assert.equal(MacPermissions.statusChipText('nonsense'), 'Unknown', 'an unlisted status reads as Unknown');
    assert.equal(MacPermissions.statusChipText(undefined), 'Unknown');
  });

  it('builds the identity line with the local fallback', () => {
    assert.equal(MacPermissions.identityLine({ kind: 'bundle', clientId: 'com.memda.app', teamId: 'ABCDE12345', path: '/Applications/Memda.app' }), 'com.memda.app · ABCDE12345 · /Applications/Memda.app');
    // A `path` identity prints the path once — no `· local ·` team text.
    assert.equal(MacPermissions.identityLine({ kind: 'path', clientId: '/usr/local/bin/node', path: '/usr/local/bin/node' }), '/usr/local/bin/node');
    assert.equal(MacPermissions.identityLine(null), ' · local · ');
  });

  it('fills the loss label and refuses an unknown cause', () => {
    assert.equal(MacPermissions.lossText({ cause: 'revoked_or_reset' }, 'Full Disk Access'), 'Full Disk Access for Memda was turned off.');
    assert.equal(MacPermissions.lossText({ cause: 'identity_changed' }, 'Screen Recording'), 'Memda\'s signature changed, so macOS treats it as new. Turn Memda on again in Screen Recording.');
    assert.equal(MacPermissions.lossText({ cause: 'cutover' }, 'x'), 'Memda now appears as Memda in System Settings. Turn it on once in Full Disk Access; the old \'node\' entries can be removed.');
    assert.equal(MacPermissions.lossText({ cause: 'never_granted' }, 'x'), '', 'never_granted is not a banner cause');
    assert.equal(MacPermissions.lossText(null, 'x'), '');
  });

  it('rowDescription falls back to empty for an unlisted id', () => {
    assert.equal(MacPermissions.rowDescription('fda'), COPY.rows.fda);
    assert.equal(MacPermissions.rowDescription('made_up'), '');
  });
});

describe('buildRow only ever carries a registry id and the copy description', () => {
  it('every registry id renders a row whose data-perm-id is in the registry and whose description is the copy', () => {
    for (const id of PERMISSION_IDS) {
      const node = MacPermissions.buildRow(fakeRoot(), ROW(id, { required: id !== 'notifications' }));
      assert.equal(node.attributes['data-perm-id'], id);
      assert.ok(PERMISSION_IDS.includes(node.attributes['data-perm-id']), `${id} is a registry id`);
      const desc = (node.children || []).find((c) => c.className === 'mac-perm-row-desc');
      assert.ok(desc, `${id} carries a description`);
      assert.equal(desc.textContent, COPY.rows[id] || 'server-said');
    }
  });

  it('renders the unavailable chip with its tooltip and no Ask button', () => {
    const node = MacPermissions.buildRow(fakeRoot(), ROW('screen', { status: 'unavailable', canRequest: true }));
    const head = (node.children || []).find((c) => c.className === 'mac-perm-row-head');
    const chip = (head.children || []).find((c) => c.className && c.className.indexOf('mac-perm-status') === 0);
    assert.equal(chip.textContent, 'Not checkable yet');
    assert.equal(chip.title, COPY.unavailableTooltip);
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const ask = (actions.children || []).find((c) => c.attributes && c.attributes['data-perm-action'] === 'request');
    assert.equal(ask, undefined, 'an unavailable row never offers Ask macOS');
  });

  it('offers Ask macOS on a requestable, non-unavailable row', () => {
    const node = MacPermissions.buildRow(fakeRoot(), ROW('screen', { status: 'denied', canRequest: true }));
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const ask = (actions.children || []).find((c) => c.attributes && c.attributes['data-perm-action'] === 'request');
    assert.equal(ask.textContent, 'Ask macOS');
  });

  it('the fda row is labelled "Open Full Disk Access" and offers no Ask', () => {
    const node = MacPermissions.buildRow(fakeRoot(), ROW('fda', { canRequest: false }));
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const open = (actions.children || []).find((c) => c.attributes && c.attributes['data-perm-action'] === 'open');
    const ask = (actions.children || []).find((c) => c.attributes && c.attributes['data-perm-action'] === 'request');
    assert.equal(open.textContent, 'Open Full Disk Access');
    assert.equal(open.className, 'setup-btn setup-btn-primary mac-perm-open', 'the fda open control is the primary button');
    assert.equal(ask, undefined);
  });

  it('a not-granted path fda row shows the primary, Copy path, Show in Finder, the path once and the 3 ⌘⇧G steps', () => {
    const identity = { kind: 'path', clientId: '/usr/local/bin/node', path: '/usr/local/bin/node' };
    const node = MacPermissions.buildRow(fakeRoot(), ROW('fda', { canRequest: false }), identity);
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const actions_ = actions.children || [];
    const actionFor = (name) => actions_.find((c) => c.attributes && c.attributes['data-perm-action'] === name);
    // Order: primary open, Copy path, Show in Finder, then the path and the steps.
    const order = actions_.map((c) => (c.attributes && c.attributes['data-perm-action']) || c.className);
    assert.ok(order.indexOf('open') < order.indexOf('copy'), 'open precedes copy');
    assert.ok(order.indexOf('copy') < order.indexOf('reveal'), 'copy precedes reveal');
    assert.ok(order.indexOf('reveal') < order.indexOf('mac-perm-path'), 'reveal precedes the path');
    assert.ok(order.indexOf('mac-perm-path') < order.indexOf('mac-perm-steps'), 'the path precedes the steps');
    assert.equal(actionFor('copy').textContent, 'Copy path');
    assert.equal(actionFor('reveal').textContent, 'Show in Finder');
    const code = actions_.find((c) => c.className === 'mac-perm-path');
    assert.equal(code.textContent, '/usr/local/bin/node', 'the path is shown exactly once, un-suffixed');
    const label = actions_.find((c) => c.className === 'mac-perm-fda-add');
    assert.equal(label.textContent, 'Add this program to Full Disk Access:');
    const steps = actions_.find((c) => c.className === 'mac-perm-steps');
    assert.equal(steps.tagName, 'OL');
    assert.deepEqual((steps.children || []).map((li) => li.textContent), COPY.fdaSteps);
  });

  it('a bundle fda row shows the bundle path and the same three buttons, but no ⌘⇧G steps', () => {
    const identity = { kind: 'bundle', clientId: 'com.memda.app', teamId: 'ABCDE12345', path: '/Applications/Memda.app' };
    const node = MacPermissions.buildRow(fakeRoot(), ROW('fda', { canRequest: false }), identity);
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const actions_ = actions.children || [];
    const byAction = (name) => actions_.filter((c) => c.attributes && c.attributes['data-perm-action'] === name);
    assert.equal(byAction('open').length, 1);
    assert.equal(byAction('copy').length, 1);
    assert.equal(byAction('reveal').length, 1);
    const code = actions_.find((c) => c.className === 'mac-perm-path');
    assert.equal(code.textContent, '/Applications/Memda.app', 'the bundle path is shown');
    assert.equal(actions_.find((c) => c.className === 'mac-perm-steps'), undefined, 'no ⌘⇧G steps for a bundle');
  });

  it('a granted fda row keeps the primary button but drops every secondary control', () => {
    const identity = { kind: 'path', clientId: '/usr/local/bin/node', path: '/usr/local/bin/node' };
    const node = MacPermissions.buildRow(fakeRoot(), ROW('fda', { status: 'granted' }), identity);
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const names = (actions.children || []).map((c) => c.attributes && c.attributes['data-perm-action']);
    assert.deepEqual(names.filter(Boolean), ['open'], 'only the primary remains');
    assert.equal((actions.children || []).find((c) => c.className === 'mac-perm-path'), undefined);
  });

  it('notifications never offers Ask macOS and shows "Open settings"', () => {
    const node = MacPermissions.buildRow(fakeRoot(), ROW('notifications', { status: 'granted', canRequest: true }));
    const actions = (node.children || []).find((c) => c.className === 'mac-perm-actions');
    const open = (actions.children || []).find((c) => c.attributes && c.attributes['data-perm-action'] === 'open');
    const ask = (actions.children || []).find((c) => c.attributes && c.attributes['data-perm-action'] === 'request');
    assert.equal(open.textContent, 'Open settings');
    assert.equal(ask, undefined);
  });

  it('row text carries no markup (textContent, never innerHTML)', () => {
    const node = MacPermissions.buildRow(fakeRoot(), ROW('fda', { label: '<img src=x onerror=alert(1)>' }));
    assert.equal(textOf(node).includes('<img'), true, 'the label is shown as text');
    assert.equal('innerHTML' in node, false, 'buildRow never writes innerHTML');
  });
});

describe('the launcher-switch card', () => {
  const COMMAND = 'node /Users/example/checkout/packages/installer/bin/create-memda.js service --checkout /Users/example/checkout --port 4567 --build-memda-app';

  it('pins the card copy verbatim', () => {
    assert.equal(COPY.launcherSwitchTitle, "Make macOS show 'Memda' instead of 'node'");
    assert.equal(COPY.launcherSwitchWarning, 'This restarts Memda, and you will turn each permission on once more for Memda.');
    assert.equal(typeof COPY.launcherSwitchBody, 'string');
    assert.ok(COPY.launcherSwitchBody.length > 0, 'the one-line explanation is present');
    assert.equal(COPY.buttons.copyCommand, 'Copy');
  });

  it('builds the card with the title, body, command in a <code>, Copy and Dismiss', () => {
    const win = fakeWindow();
    const card = MacPermissions.buildLauncherCard(win, { command: COMMAND });
    assert.equal(card.className, 'mac-perm-launcher');
    assert.equal(card.attributes['data-perm-launcher'], '');
    assert.equal(findClass(card, 'mac-perm-launcher-title').textContent, COPY.launcherSwitchTitle);
    assert.equal(findClass(card, 'mac-perm-launcher-body').textContent, COPY.launcherSwitchBody);
    assert.equal(findClass(card, 'mac-perm-launcher-warning').textContent, COPY.launcherSwitchWarning);
    const code = findClass(card, 'mac-perm-launcher-command');
    assert.equal(code.tagName, 'CODE');
    assert.equal(code.textContent, COMMAND);
    const late = findAction(card, 'launcher-copy');
    assert.equal(late.textContent, 'Copy');
    const dismiss = findAction(card, 'launcher-dismiss');
    assert.equal(dismiss.textContent, 'Dismiss');
  });

  it('the card never runs the command — Copy copies, Dismiss dismisses, nothing else', () => {
    const win = fakeWindow();
    const card = MacPermissions.buildLauncherCard(win, { command: COMMAND });
    const actions = [];
    (function walk(node) {
      for (const child of node.children || []) {
        if (child.attributes && child.attributes['data-perm-action']) actions.push(child.attributes['data-perm-action']);
        walk(child);
      }
    }(card));
    assert.deepEqual(actions.sort(), ['launcher-copy', 'launcher-dismiss'], 'the only two controls are Copy and Dismiss');
    assert.equal(win.__store.has('__ran'), false, 'building the card runs nothing');
  });

  it('Copy writes the command to the clipboard and confirms inline with "Copied"', async () => {
    const win = fakeWindow();
    const card = MacPermissions.buildLauncherCard(win, { command: COMMAND });
    await findAction(card, 'launcher-copy').handlers.click[0]();
    assert.equal(win.__store.get('__copied'), COMMAND, 'the exact command was written');
    assert.equal(card.querySelector('[data-perm-inline]').textContent, COPY.copied);
  });

  it('Dismiss remembers the choice per browser and removes the card', () => {
    const win = fakeWindow();
    const host = fakeEl('div');
    const card = MacPermissions.buildLauncherCard(win, { command: COMMAND });
    host.appendChild(card);
    findAction(card, 'launcher-dismiss').handlers.click[0]();
    assert.equal(win.localStorage.getItem(MacPermissions.LAUNCHER_DISMISS_KEY), '1');
    assert.equal(host.children.includes(card), false, 'the card is removed from the DOM');
  });
});

describe('index.html / setup.js wiring', () => {
  it('loads the asset next to the other setup scripts, and stays out of the frozen index.html markup', () => {
    assert.ok(INDEX_SOURCE.includes('/js/setup-mac-permissions.js?v=__CTM_ASSET_EPOCH__'), 'the asset is loaded');
    // public/index.html is size-frozen, so the module builds the tab and section itself; a regression
    // that adds them back to the frozen file would fail the freeze lint, and this catches it here too.
    assert.ok(!INDEX_SOURCE.includes('data-tab="macperms"'), 'the tab button is not declared in index.html');
    assert.ok(!INDEX_SOURCE.includes('id="setup-section-macperms"'), 'the section is not declared in index.html');
  });

  it('the module builds the tab after Access and the section before Advanced', () => {
    const src = fs.readFileSync(path.join(CTM_ROOT, 'public', 'js', 'setup-mac-permissions.js'), 'utf8');
    assert.ok(src.includes('.setup-tab[data-tab="access"]'), 'the tab is inserted after the Access button');
    assert.ok(src.includes("setAttribute('data-tab', 'macperms')"), 'the tab carries data-tab=macperms');
    assert.ok(src.includes("getElementById('setup-section-advanced')"), 'the section is inserted before Advanced');
  });

  it('setup.js notifies the module on every tab switch', () => {
    assert.ok(SETUP_SOURCE.includes('window.MacPermissions.onSetupTabChange(target)'), 'the tab switch calls the module');
  });
});

// --- one loss notice for all undismissed banner losses -------------------------------------------
// The regression: render() looped snapshot.losses and appended one `.mac-perm-loss` per banner loss,
// so N identical `cutover` losses (no {label} in that template) painted N identical banners. These
// tests run the module's real render() against a document double that implements the surface
// _ensureElements/render touch, so the dedup and the shared Dismiss are exercised end to end.

/** A document double: createElement + getElementById over every node ever created, plus a
 *  textContent setter that clears children the way the real DOM does (render() relies on that). */
function fakeDoc() {
  const all = [];
  function node(tag) {
    const n = {
      tagName: String(tag || '').toUpperCase(),
      id: '', className: '', type: '', title: '', style: {}, children: [], handlers: {}, attributes: {},
      setAttribute(name, value) { n.attributes[name] = String(value); },
      getAttribute(name) { return name in n.attributes ? n.attributes[name] : null; },
      appendChild(child) { n.children.push(child); child.parentNode = n; return child; },
      addEventListener(type, handler) { (n.handlers[type] = n.handlers[type] || []).push(handler); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      classList: { add() {}, remove() {}, toggle() {} },
      remove() {
        if (!n.parentNode) return;
        const list = n.parentNode.children;
        const i = list.indexOf(n);
        if (i >= 0) list.splice(i, 1);
        n.parentNode = undefined;
      },
    };
    Object.defineProperty(n, 'textContent', {
      get() { return n._text || ''; },
      set(value) { n._text = String(value); n.children.length = 0; },
    });
    all.push(n);
    return n;
  }
  const panel = node('div');
  panel.id = 'setup-panel';
  return {
    createElement: node,
    getElementById: (id) => all.find((x) => x.id === id) || null,
    addEventListener() {},
    readyState: 'complete',
    visibilityState: 'visible',
  };
}

function fakeRenderWindow() {
  const store = new Map();
  return {
    document: fakeDoc(),
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    __store: store,
  };
}

/** A banner-worthy loss (the shape the server's ledger emits). */
function bannerLoss(cause, permissionId, dismissKey, extra) {
  return Object.assign({ permissionId, cause, dismissKey, banner: true }, extra || {});
}

function snapshotWith(losses, rows) {
  return {
    platform: 'darwin',
    tier: 3,
    identity: { kind: 'bundle', clientId: 'com.example.app', teamId: 'ABCDE12345', path: '/Applications/Example.app' },
    rows: rows || [],
    losses: losses || [],
  };
}

const LOST_ROWS = [
  ROW('fda', { label: 'Full Disk Access' }),
  ROW('screen', { label: 'Screen Recording' }),
  ROW('accessibility', { label: 'Accessibility' }),
  ROW('automation_messages', { label: 'Messages' }),
];

function hasClass(node, token) {
  return String(node.className || '').split(/\s+/).includes(token);
}

function lossNoticesIn(w) {
  const section = w.document.getElementById(MacPermissions.SECTION_ID);
  return (section ? section.children : []).filter((c) => hasClass(c, 'mac-perm-loss'));
}

function clickDismiss(notice) {
  const button = walkFind(notice, (c) => hasClass(c, 'mac-perm-loss-dismiss'));
  assert.ok(button, 'the notice carries a Dismiss button');
  button.handlers.click[0]();
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

describe('one notice for all undismissed banner losses', () => {
  it('four cutover losses render ONE notice with the sentence once and every lost row', () => {
    const w = fakeRenderWindow();
    const losses = [
      bannerLoss('cutover', 'fda', 'perm-loss:fda:fp1'),
      bannerLoss('cutover', 'screen', 'perm-loss:screen:fp1'),
      bannerLoss('cutover', 'accessibility', 'perm-loss:accessibility:fp1'),
      bannerLoss('cutover', 'automation_messages', 'perm-loss:automation_messages:fp1'),
    ];
    MacPermissions.render(w, snapshotWith(losses, LOST_ROWS));

    const notices = lossNoticesIn(w);
    assert.equal(notices.length, 1, 'exactly one .mac-perm-loss');
    const notice = notices[0];
    assert.equal(notice.attributes['data-perm-loss'], 'perm-loss:fda:fp1 perm-loss:screen:fp1 perm-loss:accessibility:fp1 perm-loss:automation_messages:fp1');
    assert.equal(countOccurrences(textOf(notice), COPY.loss.cutover), 1, 'the cutover sentence appears exactly once');
    const list = walkFind(notice, (c) => c.attributes && c.attributes['data-perm-loss-rows'] !== undefined);
    assert.ok(list, 'the lost rows are listed');
    assert.deepEqual(list.children.map((li) => li.textContent), ['Full Disk Access', 'Screen Recording', 'Accessibility', 'Messages']);
    assert.equal(textOf(notice).includes(COPY.lossRowsLabel), true, 'the rows label is the copy string');
    assert.equal('innerHTML' in notice, false, 'the notice is built with textContent only');
  });

  it('Dismiss forgets every shown key and the same snapshot then renders nothing', () => {
    const w = fakeRenderWindow();
    const losses = [
      bannerLoss('cutover', 'fda', 'perm-loss:fda:fp1'),
      bannerLoss('cutover', 'screen', 'perm-loss:screen:fp1'),
      bannerLoss('cutover', 'accessibility', 'perm-loss:accessibility:fp1'),
      bannerLoss('cutover', 'automation_messages', 'perm-loss:automation_messages:fp1'),
    ];
    const snapshot = snapshotWith(losses, LOST_ROWS);
    MacPermissions.render(w, snapshot);
    clickDismiss(lossNoticesIn(w)[0]);

    const stored = JSON.parse(w.localStorage.getItem(MacPermissions.DISMISS_KEY));
    assert.deepEqual(stored.slice().sort(), [
      'perm-loss:accessibility:fp1',
      'perm-loss:automation_messages:fp1',
      'perm-loss:fda:fp1',
      'perm-loss:screen:fp1',
    ]);
    assert.equal(lossNoticesIn(w).length, 0, 'the notice is removed from the DOM');

    MacPermissions.render(w, snapshot);
    assert.equal(lossNoticesIn(w).length, 0, 're-rendering the same snapshot shows no notice');
  });

  it('a later loss with a NEW dismissKey renders a notice again', () => {
    const w = fakeRenderWindow();
    MacPermissions.render(w, snapshotWith([bannerLoss('cutover', 'screen', 'perm-loss:screen:fp1')], LOST_ROWS));
    clickDismiss(lossNoticesIn(w)[0]);
    assert.equal(lossNoticesIn(w).length, 0);

    MacPermissions.render(w, snapshotWith([bannerLoss('cutover', 'screen', 'perm-loss:screen:fp2')], LOST_ROWS));
    const notices = lossNoticesIn(w);
    assert.equal(notices.length, 1, 'a new fingerprint shows the notice once more');
    assert.equal(notices[0].attributes['data-perm-loss'], 'perm-loss:screen:fp2');
  });

  it('mixed causes give one notice with each distinct sentence once', () => {
    const w = fakeRenderWindow();
    const losses = [
      bannerLoss('revoked_or_reset', 'fda', 'perm-loss:fda:fp1'),
      bannerLoss('cutover', 'screen', 'perm-loss:screen:fp1'),
      bannerLoss('cutover', 'accessibility', 'perm-loss:accessibility:fp1'),
    ];
    MacPermissions.render(w, snapshotWith(losses, LOST_ROWS));
    const notices = lossNoticesIn(w);
    assert.equal(notices.length, 1, 'one notice for the mixed set');
    const text = textOf(notices[0]);
    assert.equal(countOccurrences(text, COPY.loss.revoked_or_reset.replace('{label}', 'Full Disk Access')), 1, 'the revoked sentence appears once');
    assert.equal(countOccurrences(text, COPY.loss.cutover), 1, 'the cutover sentence appears once');
    const list = walkFind(notices[0], (c) => c.attributes && c.attributes['data-perm-loss-rows'] !== undefined);
    assert.deepEqual(list.children.map((li) => li.textContent), ['Full Disk Access', 'Screen Recording', 'Accessibility']);
  });

  it('banner:false losses are never shown', () => {
    const w = fakeRenderWindow();
    const losses = [
      bannerLoss('cutover', 'fda', 'perm-loss:fda:fp1', { banner: false }),
      bannerLoss('revoked_or_reset', 'screen', 'perm-loss:screen:fp1'),
    ];
    MacPermissions.render(w, snapshotWith(losses, LOST_ROWS));
    const notices = lossNoticesIn(w);
    assert.equal(notices.length, 1, 'the non-banner loss is dropped');
    assert.equal(notices[0].attributes['data-perm-loss'], 'perm-loss:screen:fp1');
    assert.equal(textOf(notices[0]).includes(COPY.loss.cutover), false);
  });

  it('probe: a loss with no matching row falls back to its permissionId for sentence and list', () => {
    const w = fakeRenderWindow();
    MacPermissions.render(w, snapshotWith([bannerLoss('revoked_or_reset', 'screen', 'perm-loss:screen:fp1')], []));
    const notice = lossNoticesIn(w)[0];
    assert.equal(textOf(notice).includes('screen for Memda was turned off.'), true);
    const list = walkFind(notice, (c) => c.attributes && c.attributes['data-perm-loss-rows'] !== undefined);
    assert.deepEqual(list.children.map((li) => li.textContent), ['screen']);
  });

  it('probe: no losses means no notice, and every loss dismissed means no notice', () => {
    const w = fakeRenderWindow();
    MacPermissions.render(w, snapshotWith([], LOST_ROWS));
    assert.equal(lossNoticesIn(w).length, 0, 'an empty loss list shows nothing');

    const losses = [bannerLoss('cutover', 'fda', 'perm-loss:fda:fp1')];
    MacPermissions.render(w, snapshotWith(losses, LOST_ROWS));
    clickDismiss(lossNoticesIn(w)[0]);
    MacPermissions.render(w, snapshotWith(losses, LOST_ROWS));
    assert.equal(lossNoticesIn(w).length, 0, 'a dismissed-only snapshot shows nothing');
  });

  it('probe: duplicate permissionIds collapse to one row label but keep both dismissKeys', () => {
    const w = fakeRenderWindow();
    const losses = [
      bannerLoss('revoked_or_reset', 'fda', 'perm-loss:fda:a'),
      bannerLoss('revoked_or_reset', 'fda', 'perm-loss:fda:b'),
    ];
    MacPermissions.render(w, snapshotWith(losses, LOST_ROWS));
    const notice = lossNoticesIn(w)[0];
    assert.equal(notice.attributes['data-perm-loss'], 'perm-loss:fda:a perm-loss:fda:b');
    const list = walkFind(notice, (c) => c.attributes && c.attributes['data-perm-loss-rows'] !== undefined);
    assert.deepEqual(list.children.map((li) => li.textContent), ['Full Disk Access'], 'the label is listed once');
    assert.equal(countOccurrences(textOf(notice), COPY.loss.revoked_or_reset.replace('{label}', 'Full Disk Access')), 1);
  });

  it('pins the new copy string verbatim', () => {
    assert.equal(COPY.lossRowsLabel, 'Affected:');
  });
});
