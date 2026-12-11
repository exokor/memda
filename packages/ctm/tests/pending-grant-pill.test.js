'use strict';

// @test-inputs: ../public/js/core/pending-grant-pill.js ../public/js/core/grant-card.js ../public/js/core/grant-failure-text.js ../public/js/core/grant-card-hub-asks.js

// The desktop top
// bar's owner-wide "N to approve" pill — the surface that reaches the owner on ANY tab (the owner
// looked at the right tab and still missed the grant).
//
// Tier: unit. The module is pure (`pendingGrantTotals` / `renderPendingGrantPill`) plus one container
// binding; the container is a hand-written double, exactly like grant-card.test.js's DOM dust. No port,
// no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');

// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
// the served URL is the only executable form, so a node consumer runs the CAPTURED program in a vm realm
// whose `module` object receives the file's own `module.exports` and whose `require` resolves its sibling
// scripts (grant-failure-text.js, grant-card-hub-asks.js). The old `require('../public/js/core/grant-card')`
// now reads the split descriptor and yields {} — so pending-grant-pill.js's `_pgpDep` (which reads a name
// global-first, then `require`) would degrade its target summaries to the bare action name. Publish the
// three helpers the pill borrows on `globalThis` the way index.html's <script> order does.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
const CARD_DEPS = ['grantActionSummary', 'rowPendingGrantsOf', 'rowPendingGrantCountOf'];
test.before(async () => {
  const realm = { module: { exports: {} }, console };
  realm.require = Module.createRequire(CARD_FILE);
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card.js'), realm);
  for (const name of CARD_DEPS) globalThis[name] = realm.module.exports[name];
});
test.after(() => {
  for (const name of CARD_DEPS) delete globalThis[name];
});

const pill = require('../public/js/core/pending-grant-pill.js');

const EM_LOCAL = 'abcdef01-0000-4000-8000-000000000001';
const EM_BOX = 'abcdef01-0000-4000-8000-000000000002';
const G_LOCAL = 'g_0000000000000001';
const G_BOX_OLD = 'g_0000000000000002';
const G_BOX_NEW = 'g_0000000000000003';
const GIT_TARGET = { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) };

const grant = (id, action, target, createdAt) => ({
  id, action, target, created_at: createdAt, expires_at: '2099-01-01T00:00:00.000Z',
});

// The fixture: one local EM row and one box row (`machine: 'box-beta'`) carrying 1 and 2 grants.
function sessionsWithGrants() {
  return new Map([
    [EM_LOCAL, {
      id: EM_LOCAL,
      meta: {
        machineName: 'box-alpha', pendingGrantCount: 1,
        pendingGrants: [grant(G_LOCAL, 'npm_publish', { package: 'demo-pkg', version: '1.2.3' }, '2026-11-16T05:00:00.000Z')],
      },
    }],
    [EM_BOX, {
      id: EM_BOX,
      meta: {
        machineName: 'box-beta', pendingGrantCount: 2,
        pendingGrants: [
          grant(G_BOX_OLD, 'git_push', GIT_TARGET, '2026-11-16T04:48:10.439Z'),
          grant(G_BOX_NEW, 'restart_primary', { service: 'ctm', machine: 'box-beta' }, '2026-11-16T06:00:00.000Z'),
        ],
      },
    }],
  ]);
}

function fakePillContainer() {
  const handlers = [];
  return {
    innerHTML: '', hidden: true, handlers,
    addEventListener(type, fn) { handlers.push({ type, fn }); },
  };
}

function clickEvent(sessionId) {
  const button = {
    getAttribute(name) { return name === 'data-pending-grant-session' ? sessionId : null; },
  };
  return {
    target: { closest: (selector) => (selector === '[data-pending-grant-session]' ? button : null) },
    preventDefault() {},
  };
}

test('2 EM rows carrying 1 + 2 grants total 3, and the OLDEST grant is named', () => {
  const totals = pill.pendingGrantTotals(sessionsWithGrants());
  assert.equal(totals.total, 3);
  assert.deepEqual(totals.oldest, {
    sessionId: EM_BOX,           // the box row owns the 04:48 grant
    grantId: G_BOX_OLD,
    action: 'git_push',
    summary: 'git@github.com:owner/repo.git aaaaaaaaaaaa → refs/heads/main', // grantActionSummary
  });
  assert.equal(pill.PENDING_GRANT_PILL_ID, 'pending-grant-pill');
});

test('the count is the row\'s own pendingGrantCount (the list may be capped), else the list length', () => {
  const capped = new Map([[EM_BOX, { meta: { pendingGrantCount: 9, pendingGrants: [grant(G_BOX_OLD, 'other', { description: 'x' }, '2026-11-16T04:48:10.439Z')] } }]]);
  assert.equal(pill.pendingGrantTotals(capped).total, 9);
  const listed = new Map([[EM_BOX, { pendingGrants: [grant(G_BOX_OLD, 'other', { description: 'x' }, '2026-11-16T04:48:10.439Z')] }]]);
  assert.equal(pill.pendingGrantTotals(listed).total, 1);
  // a row with neither key contributes nothing
  assert.deepEqual(pill.pendingGrantTotals(new Map([['plain', { meta: {} }]])), { total: 0, oldest: null });
  assert.deepEqual(pill.pendingGrantTotals(undefined), { total: 0, oldest: null });
});

test('the row\'s own (unspread) pendingGrants shape is read too, and `oldest` breaks no ties wrongly', () => {
  const totals = pill.pendingGrantTotals(new Map([[EM_LOCAL, {
    pendingGrants: [
      grant(G_LOCAL, 'other', { description: 'second' }, '2026-11-16T07:00:00.000Z'),
      grant(G_BOX_NEW, 'other', { description: 'first' }, '2026-11-16T03:00:00.000Z'),
    ],
  }]]));
  assert.equal(totals.total, 2);
  assert.equal(totals.oldest.grantId, G_BOX_NEW);
  assert.equal(totals.oldest.summary, 'first');
});

test('the pill is "" at 0, reads "3 to approve", and titles the oldest action and summary', () => {
  assert.equal(pill.renderPendingGrantPill({ total: 0, oldest: null }, {}), '');
  assert.equal(pill.renderPendingGrantPill(pill.pendingGrantTotals(new Map()), {}), '');

  const totals = pill.pendingGrantTotals(sessionsWithGrants());
  const html = pill.renderPendingGrantPill(totals, {});
  assert.match(html, /^<button type="button"/);
  assert.match(html, />3 to approve<\/button>$/);
  assert.match(html, /class="pending-grant-pill"/);
  assert.match(html, /data-pending-grant-pill/);
  assert.match(html, /data-pending-grant-session="abcdef01-0000-4000-8000-000000000002"/, 'the oldest grant\'s session');
  assert.match(html, /title="git_push: git@github\.com:owner\/repo\.git aaaaaaaaaaaa → refs\/heads\/main"/);
  assert.match(html, /color:var\(--yellow, #e0af68\)/, 'the program-lanes-waiting colour, inline');
});

test('a caller-supplied escHtml is used on the label, the title and the session id', () => {
  const html = pill.renderPendingGrantPill({
    total: 2, oldest: { sessionId: 's"1', grantId: 'g', action: 'other', summary: '<b>x</b>' },
  }, { escHtml: (v) => `[${v}]` });
  assert.match(html, />\[2 to approve\]</);
  assert.match(html, /title="\[other: <b>x<\/b>\]"/);
  assert.match(html, /data-pending-grant-session="\[s"1\]"/);
});

test('a click calls activate(oldest sessionId) once, and a second sync never binds a second handler', () => {
  const state = { sessions: sessionsWithGrants() };
  const container = fakePillContainer();
  const activated = [];

  const first = pill.syncPendingGrantPill(state, container, { activate: (id) => activated.push(id) });
  assert.equal(first.total, 3);
  assert.match(container.innerHTML, /3 to approve/);
  assert.equal(container.hidden, false);
  assert.equal(container.handlers.length, 1, 'one delegated handler');

  const rendered = /data-pending-grant-session="([^"]*)"/.exec(container.innerHTML);
  assert.equal(rendered[1], EM_BOX);
  container.handlers[0].fn(clickEvent(rendered[1]));
  assert.deepEqual(activated, [EM_BOX], 'activate(oldest.sessionId), once');

  // a second sync must not stack a listener, and a click through the ORIGINAL handler still works
  pill.syncPendingGrantPill(state, container, { activate: (id) => activated.push(id) });
  assert.equal(container.handlers.length, 1);
  container.handlers[0].fn(clickEvent(EM_LOCAL));
  assert.deepEqual(activated, [EM_BOX, EM_LOCAL], 'the latest injected activate is the one re-read per click');
});

test('a click that names no session (or no activate) is a no-op, and 0 pending empties the pill', () => {
  const container = fakePillContainer();
  const activated = [];
  pill.syncPendingGrantPill({ sessions: sessionsWithGrants() }, container, {});
  container.handlers[0].fn(clickEvent(EM_BOX));
  assert.deepEqual(activated, [], 'no activate injected: nothing happens');

  const totals = pill.syncPendingGrantPill({ sessions: new Map() }, container, { activate: (id) => activated.push(id) });
  assert.deepEqual(totals, { total: 0, oldest: null });
  assert.equal(container.innerHTML, '', 'the container is emptied at 0');
  assert.equal(container.hidden, true);
  assert.equal(container.handlers.length, 1, 'an empty render still leaves exactly one handler');
  container.handlers[0].fn(clickEvent(''));
  assert.deepEqual(activated, []);
});

test('a missing container is a null no-op, never a throw', () => {
  assert.equal(pill.syncPendingGrantPill({ sessions: sessionsWithGrants() }, null, {}), null);
  assert.equal(pill.syncPendingGrantPill(undefined, undefined, {}), null);
  assert.equal(pill.syncPendingGrantPill(null, fakePillContainer(), {}).total, 0);
});
