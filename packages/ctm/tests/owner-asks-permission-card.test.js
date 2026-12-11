'use strict';

// @test-inputs: ../public/js/core/owner-asks-permission-card.js ../public/js/core/owner-asks-cards.js ../public/js/core/owner-asks-inbox-style.js ../public/js/machines-card-html.js ../public/index.html ../lib/owner-asks-permission.js

// CLIENT half — the `permission` owner-ask card, its decide leg and the
// Machines card's Mac-permission group, all in public/js/core/owner-asks-permission-card.js.
//
//   3a  the card renders the machine's display name and the row's own label, from the item;
//   3b  "Open on <machine>" posts {machine, id, decision:'open'} and says the screen line; "Check again"
//       posts 'check' and shows Granted / Still off from the answer;
//   3c  "Screen Share" is <a href="vnc://HOST"> with HOST = the machine row url's hostname, and is simply
//       absent when no url is known;
//   3d  a machine's card carries the "Mac permissions" group only when that machine owns such items.
//
// Tier: unit. Pure string renders plus a stubbed fetch — no DOM, no port, no process, no db.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const permission = require('../public/js/core/owner-asks-permission-card.js');
const cards = require('../public/js/core/owner-asks-cards.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const cardHtml = require('../public/js/machines-card-html.js');

const BOX = 'instance-box-0002';
const ROW_ID = 'permission:fda:9d2f0c14';
const FINGERPRINT = '9d2f0c14';
const NOW = 1_700_000_000_000;
const URL_ROW = 'https://studio.example.test:3456';

/** The item lib/owner-asks-permission.js `permissionAsks` emits, verbatim in shape. */
function item(overrides) {
  return Object.assign({
    id: ROW_ID,
    kind: 'permission',
    machine: BOX,
    machineName: 'box-beta',
    sessionId: '',
    sessionLabel: '',
    title: 'Turn on Full Disk Access for Memda on box-beta',
    detail: 'Unlocks conversations in other apps. A person must switch it on in System Settings on box-beta, '
      + 'or a device-management profile can grant it.',
    createdAt: 0,
    expiresAt: null,
    dismissible: true,
    actions: ['open', 'check', 'dismiss'],
    ref: { rowId: 'fda', status: 'denied', identityKind: 'bundle', identityPath: '/x/Memda.app', clientId: 'com.memda.app', fingerprint: FINGERPRINT, paneUrls: [] },
  }, overrides || {});
}

function mergedOf(asks, machines) {
  return {
    at: NOW,
    machines: machines || [{ machine: BOX, machineName: 'box-beta', reach: 'live' }],
    asks: asks,
  };
}

function esc(value) { return String(value == null ? '' : value); }

// -------------------------------------------------------------------------------------------
// The card: M's display name and the row label
// -------------------------------------------------------------------------------------------

test('the permission card renders the machine name, the row title and its detail', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([item()]), { now: NOW, sessionOnPage: () => true });
  assert.match(html, /data-owner-ask-kind="permission"/);
  assert.match(html, /class="owner-ask-kind owner-ask-kind-permission"[^>]*>Permission</);
  assert.match(html, /Turn on Full Disk Access for Memda on box-beta/);
  assert.match(html, /A person must switch it on in System Settings on box-beta/);
  // The kind's chip is styled like every other kind's, so the desktop stylesheet must name it.
  const style = require('../public/js/core/owner-asks-inbox-style.js');
  assert.match(style.OWNER_ASK_STYLE, /\.owner-ask-kind-permission\{/);
});

test('the card offers Open on <machine>, Check again and the shared Dismiss — and no Allow', () => {
  const html = cards.ownerAskItemHtml(item(), 'live', esc, { machineName: 'box-beta', now: NOW }, {});
  assert.match(html, /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
  assert.match(html, /data-owner-ask-permission="check"[^>]*>Check again</);
  assert.match(html, /data-owner-ask-permission-note="1"/);
  assert.equal((html.match(/data-owner-ask-hide="1"/g) || []).length, 1, 'exactly one Dismiss');
  assert.doesNotMatch(html, /data-owner-ask-decision="allow"/, 'a permission ask is never answered by allow');
  assert.doesNotMatch(html, /data-owner-ask-decision="open"/, 'nor by the generic go-to-session open leg');
});

// -------------------------------------------------------------------------------------------
// The Screen Share link, and its absence without a url
// -------------------------------------------------------------------------------------------

test('Screen Share is a vnc:// link whose host is the machine row url hostname', () => {
  const buttons = permission.permissionAskActionsHtml(item(), esc, { rowUrl: () => URL_ROW });
  assert.equal(buttons.length, 4, 'open, check, decline, Screen Share');
  assert.match(buttons[3], /^<a class="owner-ask-action" href="vnc:\/\/studio\.example\.test"/);
  assert.match(buttons[3], />Screen Share<\/a>$/);
  // The port, path and scheme of the row url never reach the link.
  assert.doesNotMatch(buttons[3], /3456|https:/);
  assert.equal(permission.ownerAskPermissionVncHost(URL_ROW), 'studio.example.test');
  assert.equal(permission.ownerAskPermissionVncHost('http://192.0.2.24:3456/'), '192.0.2.24');
});

test('no url is known — no Screen Share button, and no vnc literal anywhere in the card', () => {
  const buttons = permission.permissionAskActionsHtml(item(), esc, { rowUrl: () => '' });
  assert.equal(buttons.length, 3, 'open, check, decline');
  const html = cards.ownerAskItemHtml(item(), 'live', esc, { machineName: 'box-beta', now: NOW, rowUrl: () => '' }, {});
  assert.doesNotMatch(html, /vnc:\/\//);
  assert.doesNotMatch(html, /Screen Share/);
  // A row url the parser refuses is treated exactly like no url at all.
  assert.equal(permission.ownerAskPermissionVncHost('not a url'), '');
  assert.equal(permission.permissionAskActionsHtml(item(), esc, { rowUrl: () => 'not a url' }).length, 3);
});

test('the Machines card group reads the page roster for the host (machinesPageRowUrl first)', () => {
  const previous = globalThis.machinesPageRowUrl;
  const previousState = globalThis._machinesPageState;
  try {
    globalThis.machinesPageRowUrl = (id) => (id === BOX ? URL_ROW : '');
    assert.equal(permission.ownerAskPermissionRowUrl(BOX), URL_ROW);
    delete globalThis.machinesPageRowUrl;
    globalThis._machinesPageState = { machines: [{ instanceId: BOX, url: 'https://raw.example.test:3456' }] };
    assert.equal(permission.ownerAskPermissionRowUrl(BOX), 'https://raw.example.test:3456');
    assert.equal(permission.ownerAskPermissionRowUrl('instance-other'), '');
    // The host is never logged: nothing here writes it anywhere but the returned string.
    assert.equal(permission.ownerAskPermissionVncHost(permission.ownerAskPermissionRowUrl(BOX)), 'raw.example.test');
  } finally {
    if (previous === undefined) delete globalThis.machinesPageRowUrl; else globalThis.machinesPageRowUrl = previous;
    if (previousState === undefined) delete globalThis._machinesPageState; else globalThis._machinesPageState = previousState;
  }
});

// -------------------------------------------------------------------------------------------
// The two posts and their copy
// -------------------------------------------------------------------------------------------

/** A fetch stub that records its calls and answers `answer`. */
function poster(answer) {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ url: url, init: init, body: JSON.parse(init.body) });
    return Promise.resolve({
      status: answer.status,
      json: () => Promise.resolve(answer.body),
    });
  };
  return { calls: calls, fetchImpl: fetchImpl };
}

test('"Open on <machine>" posts {machine, id, decision:open} and says the screen line', async () => {
  const stub = poster({ status: 200, body: { ok: true, state: 'opened', opened: ['fda'], machine: BOX } });
  const result = await permission.permissionAskDecide(item(), 'open', { fetchImpl: stub.fetchImpl });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, '/api/owner-asks/decide');
  assert.equal(stub.calls[0].init.method, 'POST');
  assert.deepEqual(stub.calls[0].body, { machine: BOX, id: ROW_ID, decision: 'open' });
  assert.equal(result.ok, true);
  assert.equal(permission.permissionAskResultText(item(), 'open', result),
    "Opened on box-beta's screen — use Screen Sharing if you are not there");
});

test('"Check again" posts decision:check and shows Granted / Still off from the answer', async () => {
  const granted = poster({ status: 200, body: { ok: true, state: 'granted', status: 'granted' } });
  const still = poster({ status: 200, body: { ok: true, state: 'still_missing', status: 'denied' } });
  const a = await permission.permissionAskDecide(item(), 'check', { fetchImpl: granted.fetchImpl });
  const b = await permission.permissionAskDecide(item(), 'check', { fetchImpl: still.fetchImpl });
  assert.deepEqual(granted.calls[0].body, { machine: BOX, id: ROW_ID, decision: 'check' });
  assert.equal(permission.permissionAskResultText(item(), 'check', a), 'Granted');
  assert.equal(permission.permissionAskResultText(item(), 'check', b), 'Still off');
});

test('a refused or failed post says so and never throws', async () => {
  const failed = poster({ status: 502, body: { ok: false, error: 'open_failed' } });
  const result = await permission.permissionAskDecide(item(), 'open', { fetchImpl: failed.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(permission.permissionAskResultText(item(), 'open', result),
    'Could not open it on box-beta — try again');
  const thrown = await permission.permissionAskDecide(item(), 'open', {
    fetchImpl: () => Promise.reject(new Error('network down')),
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.status, 0);
  // A decision this kind does not have, or a missing machine/id, never reaches the wire.
  const untouched = poster({ status: 200, body: { ok: true } });
  assert.equal((await permission.permissionAskDecide(item(), 'allow', { fetchImpl: untouched.fetchImpl })).status, 0);
  assert.equal((await permission.permissionAskDecide(item({ machine: '' }), 'open', { fetchImpl: untouched.fetchImpl })).status, 0);
  assert.equal(untouched.calls.length, 0);
});

test('the click leg owns the two decision buttons, writes the answer into the row, and ignores Screen Share', async () => {
  const note = { textContent: '' };
  const itemNode = { querySelector: (sel) => (sel === '[data-owner-ask-permission-note]' ? note : null) };
  const button = {
    attrs: {
      'data-owner-ask-permission': 'check', 'data-owner-ask-machine': BOX,
      'data-owner-ask-id': ROW_ID, 'data-owner-ask-name': 'box-beta',
    },
    getAttribute(name) { return this.attrs[name] === undefined ? null : this.attrs[name]; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    closest(sel) { return sel === '[data-owner-ask-permission]' ? this : (sel === '[data-owner-ask-item]' ? itemNode : null); },
  };
  const stub = poster({ status: 200, body: { ok: true, state: 'granted' } });
  const handled = permission.ownerAskPermissionHandleClick({ target: button, preventDefault() {} }, { fetchImpl: stub.fetchImpl });
  assert.equal(handled, true, 'the click leg owns this click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(note.textContent, 'Granted');
  assert.equal(button.attrs['aria-disabled'], undefined, 'the in-flight flag is cleared');
  assert.deepEqual(stub.calls[0].body, { machine: BOX, id: ROW_ID, decision: 'check' });
  // The Screen Share anchor navigates itself: the leg must not swallow it.
  const anchor = Object.assign({}, button);
  anchor.attrs = Object.assign({}, button.attrs, { 'data-owner-ask-permission': 'screen' });
  assert.equal(permission.ownerAskPermissionHandleClick({ target: anchor, preventDefault() {} }, {}), false);
  // A click on anything else in the panel (a Dismiss, the backdrop) is not this module's business.
  assert.equal(permission.ownerAskPermissionHandleClick({ target: { closest: () => null } }, {}), false);
  assert.equal(permission.ownerAskPermissionHandleClick({}, {}), false);
});

// -------------------------------------------------------------------------------------------
// The Automation
// "Ask macOS on <machine>" card. The ask's actions carry `request` only for an Automation row macOS has
// not asked about yet; the card makes that the primary action and demotes "Open on <machine>".
// -------------------------------------------------------------------------------------------

/** The Automation item lib/owner-asks-permission.js emits (actions + copy): the server
 *  omits `open` while the row is `not_determined`, so the fixture mirrors that exact shape. */
function automationItem(overrides) {
  return item(Object.assign({
    id: `permission:automation_messages:${FINGERPRINT}`,
    title: 'Allow Memda to control Messages on box-beta',
    actions: ['request', 'check', 'dismiss'],
    ref: { rowId: 'automation_messages', status: 'not_determined', identityKind: 'bundle', identityPath: '/x/Memda.app', clientId: 'com.memda.app', fingerprint: FINGERPRINT, paneUrls: [] },
  }, overrides || {}));
}

test('an ask with `request` makes "Ask macOS on <machine>" primary and renders NO dead "Open on"', () => {
  const ask = automationItem();
  const buttons = permission.permissionAskActionsHtml(ask, esc, { rowUrl: () => '' });
  const first = firstButton(buttons.join(''));
  assert.match(first, /class="owner-ask-action owner-ask-action-primary"/);
  assert.match(first, /data-owner-ask-permission="request"[^>]*>Ask macOS on box-beta</);
  // The server omits `open` for a not_determined Automation row, and the client respects actions.
  assert.equal(buttons.join('').includes('data-owner-ask-permission="open"'), false, 'no dead Open beside Ask macOS');
  assert.equal(buttons.join('').includes('>Open on box-beta<'), false);
  // Check again and Don't ask again stay.
  assert.match(buttons.join(''), /data-owner-ask-permission="check"[^>]*>Check again</);
  assert.match(buttons.join(''), /data-owner-ask-permission="decline"[^>]*>Don't ask again</);
  // The button carries machine + id, so the click leg needs no other source.
  assert.match(first, /data-owner-ask-machine="instance-box-0002"/);
  assert.match(first, /data-owner-ask-id="permission:automation_messages:9d2f0c14"/);
  // A plain (fda) ask keeps "Open on <machine>" primary and never grows a request button.
  const plain = permission.permissionAskActionsHtml(item(), esc, { rowUrl: () => '' });
  assert.match(firstButton(plain.join('')), /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
  assert.equal(plain.join('').includes('data-owner-ask-permission="request"'), false);
  // A legacy ask with NO actions array still renders Open (unchanged for old items).
  const legacy = permission.permissionAskActionsHtml(item({ actions: undefined }), esc, { rowUrl: () => '' });
  assert.match(legacy.join(''), /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
});

test('permissionAskDecide posts decision:request and every state renders its exact sentence', async () => {
  const ask = automationItem();
  const states = [
    ['granted', 'Memda can now control Messages on box-beta.'],
    ['denied', "You chose Don't Allow. In System Settings › Automation › Memda on box-beta, switch Messages on — Open on box-beta is now offered."],
    ['app_not_running', 'Open Messages on box-beta, then Ask macOS again.'],
    ['no_answer', 'No one answered the dialog on box-beta within 2 minutes. Ask again when you are at box-beta.'],
    ['no_prompt', "macOS on box-beta would not show its dialog for this Memda build, so this cannot be turned on from here. Use Don't ask again to stop this card."],
    ['unavailable', 'This Memda build on box-beta has no permission helper; Ask macOS cannot run there.'],
    ['still_missing', 'macOS recorded no answer on box-beta. Check again after answering the dialog.'],
    ['', 'macOS recorded no answer on box-beta. Check again after answering the dialog.'],
  ];
  for (const [state, text] of states) {
    const stub = poster({ status: 200, body: { ok: true, state, status: state } });
    const result = await permission.permissionAskDecide(ask, 'request', { fetchImpl: stub.fetchImpl });
    assert.equal(stub.calls.length, 1, state || '(empty state)');
    assert.deepEqual(stub.calls[0].body, { machine: BOX, id: ask.id, decision: 'request' }, state);
    assert.equal(permission.permissionAskResultText(ask, 'request', result), text, state || '(empty state)');
    assert.notEqual(text, '', 'no sentence is ever empty');
  }
  // A failed POST is its own exact line — never a throw, never an empty string.
  const failed = await permission.permissionAskDecide(ask, 'request', { fetchImpl: () => Promise.reject(new Error('down')) });
  assert.equal(permission.permissionAskResultText(ask, 'request', failed), 'Could not reach box-beta — try again.');
  const refused = poster({ status: 502, body: { ok: false, error: 'request_failed' } });
  const refusedResult = await permission.permissionAskDecide(ask, 'request', { fetchImpl: refused.fetchImpl });
  assert.equal(permission.permissionAskResultText(ask, 'request', refusedResult), 'Could not reach box-beta — try again.');
});

test('ownerAskPermissionApply writes the pending line BEFORE the POST resolves', async () => {
  const ask = automationItem();
  let release = null;
  const fetchImpl = () => new Promise((resolve) => { release = () => resolve({ status: 200, json: () => Promise.resolve({ ok: true, state: 'granted', status: 'granted' }) }); });
  const note = { textContent: '' };
  const pending = permission.ownerAskPermissionApply(ask, 'request', { fetchImpl, note });
  assert.equal(note.textContent,
    'Asking macOS on box-beta… A "Memda wants to control Messages" dialog should appear on box-beta\'s screen — choose OK. This waits up to 2 minutes.',
    'the pending line is written before the POST settles');
  release();
  await pending;
  assert.equal(note.textContent, 'Memda can now control Messages on box-beta.', 'then the result sentence replaces it');
  // Every other decision gets the plain "Working…" pending line.
  const otherNote = { textContent: '' };
  const otherPending = permission.ownerAskPermissionApply(ask, 'check', { fetchImpl: () => new Promise((resolve) => { release = () => resolve({ status: 200, json: () => Promise.resolve({ ok: true, state: 'granted' }) }); }), note: otherNote });
  assert.equal(otherNote.textContent, 'Working…');
  release();
  await otherPending;
});

test('`request` + identity_unstable renders neither the "no stable signature" line nor an Open button; the same mdm without request still does', () => {
  const requestUnstable = permission.permissionAskActionsHtml(
    automationItem({ mdm: { state: 'identity_unstable' } }), esc, { rowUrl: () => '' },
  ).join('');
  assert.doesNotMatch(requestUnstable, /no stable signature/, 'the profile path is irrelevant while macOS can still ask');
  assert.equal(requestUnstable.includes('data-owner-ask-permission="open"'), false, 'and no Open button beside Ask macOS');
  assert.match(requestUnstable, /data-owner-ask-permission="request"/);
  // The same mdm state WITHOUT request keeps the line and the Open button (unchanged).
  const plainUnstable = permission.permissionAskActionsHtml(
    item({ mdm: { state: 'identity_unstable' } }), esc, { rowUrl: () => '' },
  ).join('');
  assert.match(plainUnstable, /This Memda build has no stable signature, so a profile cannot target it yet\./);
  assert.match(plainUnstable, /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
});

test('the permission note node carries aria-live="polite" wherever it renders', () => {
  assert.match(permission.permissionAskNoteHtml({ kind: 'permission' }, esc), /data-owner-ask-permission-note="1"[^>]*aria-live="polite"|aria-live="polite"[^>]*data-owner-ask-permission-note="1"/);
  assert.equal(permission.permissionAskNoteHtml({ kind: 'grant' }, esc), '', 'a non-permission ask gets no note node');
  // The Machines-card group renders the same note node, so it carries the same attribute there.
  const classes = cardHtml.MACHINES_CARD_CLASSES;
  const group = permission.permissionAskGroupHtml(
    { instanceId: BOX, displayName: 'box-beta' }, classes, esc, [item()], { groupTitle: 'Mac permissions', rowUrl: () => '' },
  );
  assert.match(group, /data-owner-ask-permission-note="1"[^>]*aria-live="polite"/);
});

test('the click leg owns the "request" button and writes the answer into the row', async () => {
  const note = { textContent: '' };
  const itemNode = { querySelector: (sel) => (sel === '[data-owner-ask-permission-note]' ? note : null) };
  const button = {
    attrs: {
      'data-owner-ask-permission': 'request', 'data-owner-ask-machine': BOX,
      'data-owner-ask-id': `permission:automation_messages:${FINGERPRINT}`, 'data-owner-ask-name': 'box-beta',
      'data-owner-ask-fingerprint': FINGERPRINT, 'data-owner-ask-row': 'automation_messages',
    },
    getAttribute(name) { return this.attrs[name] === undefined ? null : this.attrs[name]; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    closest(sel) { return sel === '[data-owner-ask-permission]' ? this : (sel === '[data-owner-ask-item]' ? itemNode : null); },
  };
  const stub = poster({ status: 200, body: { ok: true, state: 'granted', status: 'granted' } });
  assert.equal(permission.ownerAskPermissionHandleClick({ target: button, preventDefault() {} }, { fetchImpl: stub.fetchImpl }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stub.calls[0].body, { machine: BOX, id: `permission:automation_messages:${FINGERPRINT}`, decision: 'request' });
  assert.equal(note.textContent, 'Memda can now control Messages on box-beta.');
  assert.equal(button.attrs['aria-disabled'], undefined, 'the in-flight flag is cleared');
});

// -------------------------------------------------------------------------------------------
// The Machines card group
// -------------------------------------------------------------------------------------------

test('the group lists the machine\'s own items, only when it owns some', () => {
  const classes = cardHtml.MACHINES_CARD_CLASSES;
  const mine = item();
  const other = item({ id: 'permission:browser:aa', machine: 'instance-box-9999', machineName: 'box-omega' });
  const group = permission.permissionAskGroupHtml(
    { instanceId: BOX, displayName: 'box-beta' }, classes, esc, [mine, other],
    { groupTitle: 'Mac permissions', rowUrl: () => URL_ROW },
  );
  assert.match(group, /data-access-group="mac-permissions"/);
  assert.match(group, />Mac permissions</);
  assert.match(group, /Turn on Full Disk Access for Memda on box-beta/);
  assert.doesNotMatch(group, /box-omega/, 'another machine\'s item never lands on this card');
  assert.match(group, /data-owner-ask-permission-item="instance-box-0002\/permission:fda:9d2f0c14"/);
  assert.match(group, /data-owner-ask-permission="open"/);
  assert.match(group, /data-owner-ask-permission="check"/);
  assert.match(group, /href="vnc:\/\/studio\.example\.test"/);
  assert.match(group, /data-owner-ask-permission-note="1"/);
  // No items for this machine: no group at all (a card with nothing to ask for is unchanged).
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [other], { groupTitle: 'Mac permissions' }), '');
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [], { groupTitle: 'Mac permissions' }), '');
  assert.equal(permission.permissionAskGroupHtml({}, classes, esc, [mine], { groupTitle: 'Mac permissions' }), '');
  // Non-permission asks of the same machine never join the group.
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [{ kind: 'grant', machine: BOX }], { groupTitle: 'Mac permissions' }), '');
  // Requirement 3 (phone copy scan): the title is the CALLER's, never this module's — a surface
  // that names no title renders no group, so no "Mac" literal has to live in this phone-loaded file.
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [mine], { rowUrl: () => URL_ROW }), '');
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [mine], { groupTitle: '' }), '');
  assert.equal(typeof permission.OWNER_ASK_PERMISSION_GROUP_TITLE, 'undefined',
    'the title constant is gone from the module — it lives in the desktop-only caller');
});

test('machinesCardAccessHtml carries the group on the box card AND on this machine\'s own card', () => {
  const previous = globalThis.CtmOwnerAsks;
  try {
    globalThis.CtmOwnerAsks = { currentMerged: () => mergedOf([item()]) };
    const args = [
      { instanceId: BOX, displayName: 'box-beta' }, false, NOW,
      cardHtml.MACHINES_CARD_CLASSES, cardHtml.MACHINES_CARD_ACTS.desktop, {},
      { permissionGroupTitle: 'Mac permissions' },
    ];
    const box = cardHtml.machinesCardAccessHtml.apply(null, args);
    assert.match(box, /data-access-group="mac-permissions"/);
    assert.match(box, /data-access-group="permissions"/);
    const self = cardHtml.machinesCardAccessHtml.apply(null, [args[0], true, args[2], args[3], args[4], args[5], args[6]]);
    assert.match(self, /data-access-group="mac-permissions"/);
    // Requirement 3: the group's title is the CALLER's — a page that passes none renders no group,
    // which is what the phone's own Machines caller does (public/m/machines.js:764/791). The DESKTOP
    // caller (public/js/app/machines-page.js:716/743) still passes six arguments too, so it renders no
    // group until it supplies `{ permissionGroupTitle: 'Mac permissions' }` — a companion change in a
    // file this task does not own (reported, not made here).
    const noOpts = cardHtml.machinesCardAccessHtml.apply(null, [args[0], false, args[2], args[3], args[4], args[5]]);
    assert.doesNotMatch(noOpts, /mac-permissions/);
    assert.doesNotMatch(noOpts, /Mac permissions/);
    // A machine that owns nothing renders no group (byte-identical to before this change).
    globalThis.CtmOwnerAsks = { currentMerged: () => mergedOf([item({ machine: 'instance-elsewhere' })]) };
    const none = cardHtml.machinesCardAccessHtml.apply(null, args);
    assert.doesNotMatch(none, /mac-permissions/);
  } finally {
    if (previous === undefined) delete globalThis.CtmOwnerAsks; else globalThis.CtmOwnerAsks = previous;
  }
});

// -------------------------------------------------------------------------------------------
// The
// hub-annotated `ask.mdm` states: "Grant automatically", the honest lines, and the IT-admin profile.
// -------------------------------------------------------------------------------------------

/** The first <button …> in a rendered action row (the card's primary action). */
function firstButton(html) {
  const at = html.indexOf('<button');
  return at === -1 ? '' : html.slice(at, html.indexOf('</button>', at) + 9);
}

test('mdm.state "ready" makes "Grant automatically" the FIRST button and demotes "Open on <machine>"', () => {
  const ready = item({ mdm: { state: 'ready', profileUrl: '/api/mdm/pppc/profile?machine=x&fingerprint=y' } });
  const buttons = permission.permissionAskActionsHtml(ready, esc, { rowUrl: () => URL_ROW });
  assert.match(firstButton(buttons.join('')), /data-owner-ask-permission="grant"[^>]*>Grant automatically</);
  assert.match(buttons.join(''), /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
  // The primary keeps the caller's primary class; the secondary does not.
  assert.match(firstButton(buttons.join('')), /class="owner-ask-action owner-ask-action-primary"/);
  assert.match(buttons.join(''), /class="owner-ask-action" data-owner-ask-permission="open"/);
  // The push button carries the machine + fingerprint, so the click leg needs no other source.
  assert.match(firstButton(buttons.join('')), /data-owner-ask-machine="instance-box-0002"/);
  assert.match(firstButton(buttons.join('')), /data-owner-ask-fingerprint="9d2f0c14"/);
});

test('mdm.state "unconfigured" (and no mdm) keeps today\'s card — "Open on <machine>" is first', () => {
  const unconfigured = permission.permissionAskActionsHtml(item({ mdm: { state: 'unconfigured' } }), esc, { rowUrl: () => '' });
  assert.match(firstButton(unconfigured.join('')), /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
  assert.equal(unconfigured.join('').includes('data-owner-ask-permission="grant"'), false);
  // A hub that never mounted an annotator sends no `mdm` at all: also today's row, byte-for-byte.
  const plain = permission.permissionAskActionsHtml(item(), esc, { rowUrl: () => '' });
  assert.deepEqual(plain, unconfigured, 'no mdm and unconfigured render the same two buttons');
});

test('"Grant automatically" POSTs /api/mdm/pppc/push with {machine, fingerprint} through the fetch seam', async () => {
  const stub = poster({ status: 200, body: { ok: true, state: 'sent' } });
  const result = await permission.permissionAskPush(item({ mdm: { state: 'ready' } }), { fetchImpl: stub.fetchImpl });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, '/api/mdm/pppc/push');
  assert.equal(stub.calls[0].init.method, 'POST');
  assert.deepEqual(stub.calls[0].body, { machine: BOX, fingerprint: FINGERPRINT });
  assert.equal(result.ok, true);
  assert.equal(permission.permissionAskResultText(item(), 'grant', result),
    'Sending the profile to box-beta — it clears by itself within a few minutes');
  // A skip reason from the server is shown verbatim, never a silent success.
  const skipped = poster({ status: 409, body: { ok: false, state: 'managed_elsewhere' } });
  const bad = await permission.permissionAskPush(item(), { fetchImpl: skipped.fetchImpl });
  assert.equal(bad.ok, false);
  assert.equal(permission.permissionAskResultText(item(), 'grant', bad),
    'Could not grant automatically on box-beta — managed_elsewhere');
  // A machine/fingerprint-less ask never reaches the wire.
  const untouched = poster({ status: 200, body: { ok: true, state: 'sent' } });
  assert.equal((await permission.permissionAskPush(item({ machine: '' }), { fetchImpl: untouched.fetchImpl })).status, 0);
  assert.equal((await permission.permissionAskPush(item({ ref: {} }), { fetchImpl: untouched.fetchImpl })).status, 0);
  assert.equal(untouched.calls.length, 0);
});

test('the click leg owns the "grant" button and writes the server state into the row', async () => {
  const note = { textContent: '' };
  const itemNode = { querySelector: (sel) => (sel === '[data-owner-ask-permission-note]' ? note : null) };
  const button = {
    attrs: {
      'data-owner-ask-permission': 'grant', 'data-owner-ask-machine': BOX,
      'data-owner-ask-id': ROW_ID, 'data-owner-ask-name': 'box-beta', 'data-owner-ask-fingerprint': FINGERPRINT,
    },
    getAttribute(name) { return this.attrs[name] === undefined ? null : this.attrs[name]; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    closest(sel) { return sel === '[data-owner-ask-permission]' ? this : (sel === '[data-owner-ask-item]' ? itemNode : null); },
  };
  const stub = poster({ status: 200, body: { ok: true, state: 'sent' } });
  assert.equal(permission.ownerAskPermissionHandleClick({ target: button, preventDefault() {} }, { fetchImpl: stub.fetchImpl }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stub.calls[0].body, { machine: BOX, fingerprint: FINGERPRINT });
  assert.equal(note.textContent, 'Sending the profile to box-beta — it clears by itself within a few minutes');
  assert.equal(button.attrs['aria-disabled'], undefined, 'the in-flight flag is cleared');
});

test('mdm.state "managed_elsewhere" renders the line and the IT-admin profile link', () => {
  const html = permission.permissionAskActionsHtml(
    item({ mdm: { state: 'managed_elsewhere', profileUrl: '/api/mdm/pppc/profile?machine=instance-box-0002&fingerprint=9d2f0c14' } }),
    esc, { rowUrl: () => '' },
  ).join('');
  assert.match(html, /is managed by another organization's MDM\. Give your IT admin the profile\./);
  // The href is the profileUrl verbatim (this suite's `esc` is the identity function, as at line 60).
  assert.ok(
    html.includes(`<a class="owner-ask-action" href="/api/mdm/pppc/profile?machine=instance-box-0002&fingerprint=9d2f0c14"`)
    && html.includes('data-owner-ask-permission="it-admin"')
    && html.includes('>Profile for IT admin</a>'),
    `the IT-admin link renders around profileUrl, saw: ${html}`,
  );
  // No auto-grant is offered in this state, and "Open on <machine>" stays the primary action.
  assert.equal(html.includes('data-owner-ask-permission="grant"'), false);
  assert.match(firstButton(html), /data-owner-ask-permission="open"[^>]*>Open on box-beta</);
  // A missing profileUrl simply omits the link (never a broken href).
  const noUrl = permission.permissionAskActionsHtml(item({ mdm: { state: 'managed_elsewhere' } }), esc, { rowUrl: () => '' }).join('');
  assert.equal(noUrl.includes('Profile for IT admin'), false);
});

test('mdm.state "identity_unstable" renders the honest line and no auto-grant', () => {
  const html = permission.permissionAskActionsHtml(item({ mdm: { state: 'identity_unstable' } }), esc, { rowUrl: () => '' }).join('');
  assert.match(html, /This Memda build has no stable signature, so a profile cannot target it yet\./);
  assert.equal(html.includes('data-owner-ask-permission="grant"'), false);
  assert.equal(html.includes('Profile for IT admin'), false);
});

test('mdm.state "sent" shows the clears-by-itself line and keeps the re-send button', () => {
  const html = permission.permissionAskActionsHtml(item({ mdm: { state: 'sent' } }), esc, { rowUrl: () => '' }).join('');
  assert.match(html, /Your MDM profile is granting this on box-beta; this clears by itself within a few minutes\./);
  assert.match(firstButton(html), /data-owner-ask-permission="grant"[^>]*>Grant automatically</);
});

test('the phone-loaded copy of this module names no OS — no "Mac" literal survives the change', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-permission-card.js'), 'utf8');
  const { stripComments } = require('../../../tools/lib/lint-mask');
  assert.doesNotMatch(stripComments(source), /\bMac\b/, 'the card copy is machine-neutral');
});

// -------------------------------------------------------------------------------------------
// The per-Mac DECLINE (the card's own Dismiss) and the one quiet line
// -------------------------------------------------------------------------------------------

test('the card owns a "Don\'t ask again" button that posts decision:decline', async () => {
  const buttons = permission.permissionAskActionsHtml(item(), esc, { rowUrl: () => '' });
  const decline = buttons.find((b) => b.includes('data-owner-ask-permission="decline"'));
  assert.match(decline, />Don't ask again</);
  assert.match(decline, /data-owner-ask-machine="instance-box-0002"/, 'the machine rides the button');
  assert.match(decline, /data-owner-ask-id="permission:fda:9d2f0c14"/, 'and the ask id');
  // The label is machine-neutral (this file loads on the phone).
  assert.doesNotMatch(decline, /\bMac\b/);

  const stub = poster({ status: 200, body: { ok: true, state: 'declined' } });
  const result = await permission.permissionAskDecide(item(), 'decline', { fetchImpl: stub.fetchImpl });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, '/api/owner-asks/decide');
  assert.equal(stub.calls[0].init.method, 'POST');
  assert.deepEqual(stub.calls[0].body, { machine: BOX, id: ROW_ID, decision: 'decline' });
  assert.equal(result.ok, true);
  assert.equal(permission.permissionAskResultText(item(), 'decline', result), 'Won\'t ask again on box-beta.');
  // A refusal is an honest retry line — never a silent success.
  const failed = poster({ status: 400, body: { ok: false, error: 'decline_failed' } });
  const bad = await permission.permissionAskDecide(item(), 'decline', { fetchImpl: failed.fetchImpl });
  assert.equal(bad.ok, false);
  assert.equal(permission.permissionAskResultText(item(), 'decline', bad), 'Could not save that on box-beta — try again');
  // A machine-less ask never reaches the wire.
  const untouched = poster({ status: 200, body: { ok: true, state: 'declined' } });
  assert.equal((await permission.permissionAskDecide(item({ machine: '' }), 'decline', { fetchImpl: untouched.fetchImpl })).status, 0);
  assert.equal(untouched.calls.length, 0);
});

test('the click leg owns the decline button and writes the answer into the row', async () => {
  const note = { textContent: '' };
  const itemNode = { querySelector: (sel) => (sel === '[data-owner-ask-permission-note]' ? note : null) };
  const button = {
    attrs: {
      'data-owner-ask-permission': 'decline', 'data-owner-ask-machine': BOX,
      'data-owner-ask-id': ROW_ID, 'data-owner-ask-name': 'box-beta',
    },
    getAttribute(name) { return this.attrs[name] === undefined ? null : this.attrs[name]; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    closest(sel) { return sel === '[data-owner-ask-permission]' ? this : (sel === '[data-owner-ask-item]' ? itemNode : null); },
  };
  const stub = poster({ status: 200, body: { ok: true, state: 'declined' } });
  assert.equal(permission.ownerAskPermissionHandleClick({ target: button, preventDefault() {} }, { fetchImpl: stub.fetchImpl }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stub.calls[0].body, { machine: BOX, id: ROW_ID, decision: 'decline' });
  assert.equal(note.textContent, 'Won\'t ask again on box-beta.');
  assert.equal(button.attrs['aria-disabled'], undefined, 'the in-flight flag is cleared');
});

test('a declined machine renders ONE muted line — no button, no ask', () => {
  const classes = cardHtml.MACHINES_CARD_CLASSES;
  const notes = [{ machine: BOX, rowId: 'fda', text: 'Messages history and network-drive sessions are not read on this Mac (no Full Disk Access)' }];
  const group = permission.permissionAskGroupHtml(
    { instanceId: BOX, displayName: 'box-beta' }, classes, esc, [],
    { groupTitle: 'Mac permissions', permissionNotes: notes },
  );
  assert.match(group, /data-access-group="mac-permissions"/);
  assert.match(group, />Mac permissions</);
  assert.equal((group.match(/data-access-row="mac-permission-note"/g) || []).length, 1, 'exactly one line');
  assert.match(group, /Messages history and network-drive sessions are not read on this Mac \(no Full Disk Access\)/);
  assert.doesNotMatch(group, /<button/, 'no button');
  assert.doesNotMatch(group, /data-owner-ask-permission=/, 'nothing the click leg could act on');
  assert.doesNotMatch(group, /data-access-row="mac-permission"/, 'and no ask row');
  // No notes and no items: no group at all (the earlier behaviour).
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [], { groupTitle: 'Mac permissions' }), '');
  // A hostile/blank note text renders nothing rather than an empty line.
  assert.equal(permission.permissionAskGroupHtml({ instanceId: BOX }, classes, esc, [], { groupTitle: 'Mac permissions', permissionNotes: ['x', null, {}, { text: '   ' }] }), '');
});

test('machinesCardAccessHtml renders the hub\'s quiet line for a declined machine', () => {
  const previous = globalThis.CtmOwnerAsks;
  try {
    const note = { machine: BOX, rowId: 'fda', text: 'Messages history and network-drive sessions are not read on this Mac (no Full Disk Access)' };
    globalThis.CtmOwnerAsks = { currentMerged: () => mergedOf([], [{ machine: BOX, machineName: 'box-beta', reach: 'live', permissionNotes: [note] }]) };
    const args = [
      { instanceId: BOX, displayName: 'box-beta' }, false, NOW,
      cardHtml.MACHINES_CARD_CLASSES, cardHtml.MACHINES_CARD_ACTS.desktop, {},
      { permissionGroupTitle: 'Mac permissions' },
    ];
    const html = cardHtml.machinesCardAccessHtml.apply(null, args);
    assert.match(html, /data-access-row="mac-permission-note"/);
    assert.match(html, /no Full Disk Access/);
    assert.doesNotMatch(html, /data-access-row="mac-permission"/, 'a declined machine shows no ask row');
    // The merged view names another machine: this card carries no note.
    globalThis.CtmOwnerAsks = { currentMerged: () => mergedOf([], [{ machine: 'instance-elsewhere', permissionNotes: [note] }]) };
    assert.doesNotMatch(cardHtml.machinesCardAccessHtml.apply(null, args), /mac-permission-note/);
    // A merged view without machine rows (or a bare realm) renders exactly what it did before.
    globalThis.CtmOwnerAsks = { currentMerged: () => ({ at: NOW, asks: [] }) };
    assert.doesNotMatch(cardHtml.machinesCardAccessHtml.apply(null, args), /mac-permission-note/);
    delete globalThis.CtmOwnerAsks;
    assert.doesNotMatch(cardHtml.machinesCardAccessHtml.apply(null, args), /mac-permission-note/);
  } finally {
    if (previous === undefined) delete globalThis.CtmOwnerAsks; else globalThis.CtmOwnerAsks = previous;
  }
});

