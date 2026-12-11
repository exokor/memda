'use strict';

// @test-inputs: ../public/js/session-group-actions.js

// `toggleGroupPin(groupId, event)` acts on WHAT THE BUTTON SHOWS.
//
// The incident: the head's pin control renders `aria-pressed` from the tree row
// (`public/js/core/user-groups.js#groupPinButtonHtml`), while the click handler flipped
// `groupModel(id).pinned`, read from `state.sessions` meta — two copies of one visible register. When they
// diverged the owner's re-pin was stored as an UNPIN. So the test drives the SHIPPED module
// (public/js/session-group-actions.js, its one top-level IIFE) in a sandbox over a stubbed `fetch`, and
// asserts the PUT body — the wire write, not a re-typed rule.
//
// The module keeps `_writeGroup`'s local copy optimistic on every write (`_stampLocal`), which is exactly
// how the two sources can drift apart within one page load: the tests below use that to hold the button
// and the model in disagreement on purpose.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ACTIONS_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'session-group-actions.js'),
  'utf8',
);

/** One group row the page holds: `state.sessions` meta carries the client's own `group` copy. */
function sessionInGroup(id, groupId, pinned) {
  return { id: id, meta: { group: { id: groupId, name: 'Release train', pinned: pinned === true, kind: 'user', position: 0 } } };
}

/**
 * The module in a vm sandbox with the smallest page that satisfies it: `state` (a global lexical binding
 * in public/index.html, provided here as a sandbox property), a recording `fetch`, and a recording
 * `console.warn`. Every PUT the module makes is captured with its parsed body.
 */
function loadActions({ sessions = [], ok = true } = {}) {
  const requests = [];
  const warnings = [];
  const sandbox = {
    console: { warn: (...args) => { warnings.push(args); }, log: () => {}, error: () => {} },
    fetch: (url, init) => {
      requests.push({ url: url, method: init && init.method, body: init && init.body ? JSON.parse(init.body) : null });
      return Promise.resolve({ ok: ok === true, status: ok === true ? 200 : 500, json: () => Promise.resolve({ ok: ok === true }) });
    },
    state: { token: 'tok', sessions: new Map(sessions.map((s) => [s.id, s])) },
    document: { addEventListener: () => {}, removeEventListener: () => {}, querySelectorAll: () => [] },
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(ACTIONS_SOURCE, sandbox, { filename: 'session-group-actions.js' });
  return { sandbox: sandbox, requests: requests, warnings: warnings, last: () => requests[requests.length - 1] };
}

/** A click event as the inline `onclick="toggleGroupPin(id, event)"` delivers it: the button is the target. */
function pinClick({ ariaPressed, hasPinAttr = true } = {}) {
  const currentTarget = {
    getAttribute(name) {
      if (name === 'data-group-pin') return hasPinAttr ? 'grp_1' : null;
      if (name === 'aria-pressed') return ariaPressed === undefined ? null : ariaPressed;
      return null;
    },
  };
  const event = {
    currentTarget: currentTarget,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.propagationStopped = true; },
  };
  return event;
}

test('aria-pressed="false" sends {pinned:true} even when the model says pinned, and warns ONCE', async () => {
  const page = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', true)] });
  // The model (state.sessions meta) says PINNED; the button the owner clicked shows UNPRESSED. Under the
  // old handler this click was stored as an unpin — the observed incident.
  const first = pinClick({ ariaPressed: 'false' });
  await page.sandbox.toggleGroupPin('grp_1', first);
  assert.equal(page.last().method, 'PUT');
  assert.match(page.last().url, /\/api\/session-groups\/grp_1\?token=tok$/, 'the one group write route');
  assert.deepStrictEqual(page.last().body, { pinned: true },
    'the click acts on what the button SHOWS, so it pins — never the opposite of the rendered state');
  assert.equal(first.defaultPrevented, true, 'the click is still swallowed (it is a button inside the head row)');
  assert.equal(first.propagationStopped, true);

  assert.equal(page.warnings.length, 1, 'the divergence is reported exactly once');
  assert.equal(page.warnings[0][0], '[group-pin] shown/model mismatch');
  // The payload object is built inside the module's vm realm, so its fields are compared one by one.
  const detail = page.warnings[0][1];
  assert.equal(detail.groupId, 'grp_1');
  assert.equal(detail.shown, 'false', 'the SHOWN state, as the attribute renders it');
  assert.equal(detail.model, true, 'and the model side, which is what makes the drift diagnosable');

  // A second click on the same group (the first write already flipped the local copy, so the two now
  // agree) must not log again — once per group per page load.
  await page.sandbox.toggleGroupPin('grp_1', pinClick({ ariaPressed: 'false' }));
  assert.equal(page.warnings.length, 1, 'no second mismatch log for the same group');
});

test('with no event (a menu or keyboard path) the MODEL is the source', async () => {
  // The model says pinned; a no-event call flips it to unpinned.
  const pinned = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', true)] });
  await pinned.sandbox.toggleGroupPin('grp_1');
  assert.deepStrictEqual(pinned.last().body, { pinned: false }, 'no button, so the model decides');
  assert.deepStrictEqual(pinned.warnings, [], 'and there is nothing to disagree with');

  const unpinned = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', false)] });
  await unpinned.sandbox.toggleGroupPin('grp_1');
  assert.deepStrictEqual(unpinned.last().body, { pinned: true });
});

test('when the button and the model AGREE there is no warning, and the flip is still one write', async () => {
  const shownPinned = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', true)] });
  await shownPinned.sandbox.toggleGroupPin('grp_1', pinClick({ ariaPressed: 'true' }));
  assert.deepStrictEqual(shownPinned.last().body, { pinned: false }, 'pressed -> unpin');
  assert.deepStrictEqual(shownPinned.warnings, [], 'agreement is not a finding');

  const shownUnpinned = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', false)] });
  await shownUnpinned.sandbox.toggleGroupPin('grp_1', pinClick({ ariaPressed: 'false' }));
  assert.deepStrictEqual(shownUnpinned.last().body, { pinned: true }, 'unpressed -> pin');
  assert.deepStrictEqual(shownUnpinned.warnings, []);
});

test('a currentTarget with no data-group-pin, or an unusable aria-pressed, falls back to the model', async () => {
  // The event came from something else on the head row: the button contract is what `data-group-pin` says.
  const notTheButton = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', true)] });
  await notTheButton.sandbox.toggleGroupPin('grp_1', pinClick({ ariaPressed: 'false', hasPinAttr: false }));
  assert.deepStrictEqual(notTheButton.last().body, { pinned: false }, 'the model was used, as if there were no event');
  assert.deepStrictEqual(notTheButton.warnings, [], 'and an absent pin button is not a mismatch');

  // A junk `aria-pressed` (an older/foreign render) is not a state either — the model answers.
  const junk = loadActions({ sessions: [sessionInGroup('row-1', 'grp_1', false)] });
  await junk.sandbox.toggleGroupPin('grp_1', pinClick({ ariaPressed: 'mixed' }));
  assert.deepStrictEqual(junk.last().body, { pinned: true });
  assert.deepStrictEqual(junk.warnings, []);
});

test('a group the page does not hold is unpinned as far as the click is concerned', async () => {
  // No row carries the group, so `groupModel` is null and there is nothing shown: the click pins it.
  const page = loadActions({ sessions: [] });
  await page.sandbox.toggleGroupPin('grp_ghost', pinClick({ ariaPressed: 'false' }));
  assert.deepStrictEqual(page.last().body, { pinned: true });
  assert.deepStrictEqual(page.warnings, [], 'a null model is not a disagreement');
});
