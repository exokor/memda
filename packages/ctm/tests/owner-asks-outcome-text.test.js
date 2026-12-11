'use strict';

// @test-inputs: ../public/js/core/owner-asks-inbox.js ../public/m/owner-asks.js

// What a
// decision outcome SAYS. Three things, all owned by public/js/core/owner-asks-inbox.js:
//
//   * `ownerAskOutcomeText(ask, result, opts)` — the ONE sentence table: an allow names what
//     it granted and for how long, a deny says "Denied", every code is a sentence with the next step,
//     and an unknown code shows the code rather than inventing a meaning.
//   * `pruneOwnerAskDecided` — the local "answered" hide is TEMPORARY (a frame no longer listing
//     the item, or 60 s while it is still listed).
//   * `defaultOwnerAskOutcomeNotify` — the outcome's own notifier: a toast with the outcome's type, and
//     never a browser `Notification` or a "Needs you" title flash.
//
// Tier: unit. Pure functions plus hand-written DOM doubles; no port, no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const inbox = require('../public/js/core/owner-asks-inbox.js');

const BOX = 'instance-box-0002';
const NOW = 1_700_000_000_000;
const flush = () => new Promise((resolve) => setImmediate(resolve));

function ask(overrides) {
  return Object.assign({
    id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Bash: git push', detail: 'git push origin main',
    createdAt: NOW, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { approvalId: 'a1' },
  }, overrides || {});
}

function mergedOf(asks) {
  return { at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', stale: false }], asks: asks };
}

function ok(body) {
  return { ok: true, status: 200, body: body };
}

function fail(status, body) {
  return { ok: false, status: status, body: body };
}

/** A grant body the route sends back.*/
function grantedBrowser(overrides) {
  return Object.assign({
    ok: true, state: 'resolved', decision: 'allow',
    granted: { tier: 'browser', origins: ['https://github.com'], mode: 'act', developer: false, ttlSec: 3600, sessionId: 'sess-1' },
  }, overrides || {});
}

// --- the DOM dust the mounted half needs (the owner-asks-inbox.test.js style) -----------------

function fakeEl(tag) {
  const el = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [],
    setAttribute(name, value) { el.attrs[name] = value; },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null; },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener(type, fn) { el.handlers.push({ type, fn }); },
    closest() { return null; },
    fire(type, event) { for (const handler of el.handlers) if (handler.type === type) handler.fn(event); },
  };
  return el;
}

function clickEvent(attrs) {
  const node = {
    disabled: false,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  const present = (selector, name) => selector === '[' + name + ']' && attrs[name] !== undefined && attrs[name] !== null;
  return {
    node,
    target: {
      closest: (selector) => (present(selector, 'data-owner-ask-decision') || present(selector, 'data-owner-ask-open')
        || present(selector, 'data-owner-ask-pill')) ? node : null,
    },
    preventDefault() {},
  };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status: status, json: async () => body };
}

/** Run `body` with the globals the browser path reads, then put the sandbox back exactly as it was. */
async function withBrowserGlobals(toasts, notifications, body) {
  const before = new Map();
  for (const name of ['window', 'document', 'Notification']) {
    before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  globalThis.window = {
    toast: (message, opts) => { toasts.push({ message: message, opts: opts || {} }); return null; },
  };
  globalThis.document = {};
  globalThis.Notification = function Notification() { notifications.push(1); };
  try {
    return await body();
  } finally {
    for (const [name, descriptor] of before) {
      if (descriptor === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, descriptor);
    }
  }
}

// ===========================================================================================
// The success sentence is built from `granted` + the session label, in the success type,
// and the outcome path raises NO browser Notification and NO "Needs you" title flash.
// ===========================================================================================

test('an allow names the host it granted and for how long, as the success type', () => {
  assert.deepEqual(
    inbox.ownerAskOutcomeText(ask({ sessionLabel: 'example-program' }), ok(grantedBrowser()), {}),
    { text: 'Allowed example-program to use github.com for 1 h', type: 'success', cls: 'applied' },
    'the wording, exactly',
  );
  // The origin's HOST, not its URL — with or without a path, and whatever the ttl says.
  const host = (origins, ttlSec) => inbox.ownerAskOutcomeText(ask({ sessionLabel: 'lane 1' }),
    ok({ ok: true, decision: 'allow', granted: { tier: 'browser', origins: origins, ttlSec: ttlSec } }), {}).text;
  assert.equal(host(['https://github.com/owner/repo'], 3600), 'Allowed lane 1 to use github.com for 1 h');
  assert.equal(host(['https://github.com'], 1800), 'Allowed lane 1 to use github.com for 30 min');
  assert.equal(host(['https://github.com'], 7200), 'Allowed lane 1 to use github.com for 2 h');
  assert.equal(host([], 3600), 'Allowed lane 1 to use the browser for 1 h', 'no origin: the browser itself');
  // read/exec name the TIER, not a host.
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({ sessionLabel: 'lane 1' }),
    ok({ ok: true, decision: 'allow', granted: { tier: 'exec', ttlSec: 3600 } }), {}),
  { text: 'Allowed exec for lane 1 for 1 h', type: 'success', cls: 'applied' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({ sessionLabel: 'lane 1' }),
    ok({ ok: true, decision: 'allow', granted: { tier: 'read', ttlSec: 3600 } }), {}),
  { text: 'Allowed read for lane 1 for 1 h', type: 'success', cls: 'applied' });
  // A ttl the caller does not have (or an older server with no `granted` at all) still says the fact.
  assert.equal(inbox.ownerAskOutcomeText(ask({}), ok({ ok: true, state: 'resolved' }), {}).text, 'Allowed');
  assert.equal(inbox.ownerAskOutcomeText(ask({}), ok({ ok: true, decision: 'allow', granted: { tier: 'exec' } }), {}).text,
    'Allowed exec for lane 1');
});

test('a deny is "Denied" and a menu answer names the option the owner clicked', () => {
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), ok({ ok: true, state: 'resolved', decision: 'deny' }), {}),
    { text: 'Denied', type: 'success', cls: 'applied' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({ id: 'choice:sess-1', kind: 'choice' }),
    ok({ ok: true, state: 'resolved' }), { label: 'Codex', decision: 'choose' }),
  { text: 'Answered: Codex', type: 'success', cls: 'applied' }, 'the option label, not the raw value');
  assert.equal(inbox.ownerAskOutcomeText(ask({}), ok({ ok: true, state: 'resolved' }), { decision: 'choose' }).text,
    'Answered: option', 'a label the caller could not read still answers');
});

test('the session an outcome names falls back to the page resolver, then to "the session"', () => {
  const withLabel = ask({ sessionLabel: 'example-program' });
  const bare = ask({ sessionLabel: '' });
  const body = ok(grantedBrowser());
  assert.equal(inbox.ownerAskOutcomeText(bare, body, { sessionName: () => 'renamed lane' }).text,
    'Allowed renamed lane to use github.com for 1 h');
  assert.equal(inbox.ownerAskOutcomeText(bare, body, { sessionName: 'a plain string' }).text,
    'Allowed a plain string to use github.com for 1 h');
  assert.equal(inbox.ownerAskOutcomeText(bare, body, {}).text, 'Allowed the session to use github.com for 1 h');
  assert.equal(inbox.ownerAskOutcomeText(bare, body, { sessionName: () => { throw new Error('boom'); } }).text,
    'Allowed the session to use github.com for 1 h', 'a throwing resolver never reaches the sentence');
  assert.equal(inbox.ownerAskOutcomeText(withLabel, body, { sessionName: () => 'renamed lane' }).text,
    'Allowed example-program to use github.com for 1 h', 'the ask\'s own label wins');
});

test('the outcome path shows ONE success toast and never a Notification or a title flash', async () => {
  const toasts = [];
  const notifications = [];
  await withBrowserGlobals(toasts, notifications, async () => {
    const panel = fakeEl('div');
    const mount = inbox.mountOwnerAskInbox({
      root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([ask({ sessionLabel: 'example-program' })]),
      fetchImpl: async () => jsonResponse(200, grantedBrowser()), now: () => NOW, isViewing: () => true,
    });
    mount.sync();
    panel.fire('click', clickEvent({
      'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
    }));
    await flush();
    await flush();
    assert.equal(toasts.length, 1, 'exactly one toast for one answer');
    assert.equal(toasts[0].message, 'Allowed example-program to use github.com for 1 h');
    assert.equal(toasts[0].opts.type, 'success', 'the success type — the "!" warning colour is gone');
    assert.notEqual(toasts[0].opts.type, 'warning');
    assert.equal(notifications.length, 0, 'a decision outcome never raises a browser Notification');
  });
});

// ===========================================================================================
// Every code maps to its sentence, in the error type; an unknown code shows the code.
// ===========================================================================================

test('every decide code maps to its owner sentence, as the error type', () => {
  const table = [
    ['browser_ask_origin_missing', 400, 'Choose which sites to allow on the Machines page'],
    ['browser_ask_needs_card', 409, 'This needs developer mode — allow it on the Machines page'],
    ['grant_not_effective', 500, "Allowed, but it didn't take effect — open the session and retry"],
    ['use_grant_card', 400, 'Answer this on its grant card'],
    ['not_decidable', 400, 'Open the session to answer'],
    ['access_grant_invalid', 400, "That access can't be granted this way — open the Machines page"],
  ];
  for (const [code, status, sentence] of table) {
    assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(status, { ok: false, error: code }), {}),
      { text: sentence, type: 'error', cls: 'refused' }, code);
  }
  // An unreachable machine names the machine and the next step — a forward error and a dead socket read
  // the same way.
  const unreachable = { text: "box-beta is unreachable — try again when it's back", type: 'error', cls: 'refused' };
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(503, { ok: false, error: 'machine_unreachable' }), {}), unreachable);
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), { ok: false, status: 0, body: { error: 'fetch failed' } }, {}), unreachable);
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({ machineName: '' }), fail(503, { ok: false, error: 'machine_unreachable' }), {}),
    { text: "The machine that owns this session is unreachable — try again when it's back", type: 'error', cls: 'refused' });
});

test('a 202 queued answer says "Queued", never "Allowed" — and the 503 sentence is unchanged', () => {
  const queued = { ok: true, status: 202, body: { ok: true, queued: true, machine: BOX, id: 'approval:a1', expiresAt: NOW + 900000 } };
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), queued, {}),
    { text: 'Queued — applied when box-beta is back.', type: 'success', cls: 'queued' });
  // The machine is named from the ask's display name, then the route body's `machineName`; an id
  // (the ask's own or the body's) is NEVER spoken — drops that fallback (see the next test).
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({ machineName: '' }), queued, {}),
    { text: 'Queued — applied when the machine is back.', type: 'success', cls: 'queued' });
  // With no name and no id anywhere, the sentence still says something honest rather than nothing.
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({ machineName: '', machine: '' }),
    { ok: true, status: 202, body: { queued: true } }, {}),
    { text: 'Queued — applied when the machine is back.', type: 'success', cls: 'queued' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), { ok: true, status: 202, body: { queued: true, machineName: 'beta' } }, {}),
    { text: 'Queued — applied when beta is back.', type: 'success', cls: 'queued' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), queued, { machineName: 'beta' }),
    { text: 'Queued — applied when beta is back.', type: 'success', cls: 'queued' });
  // A NON-queued ok (an older hub with no queue wired) is a normal 200 — same as before, and the
  // forward 503 sentence below never changes for it either.
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), ok({ ok: true, state: 'resolved' }), { decision: 'allow' }),
    { text: 'Allowed', type: 'success', cls: 'applied' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(503, { ok: false, error: 'machine_unreachable' }), {}),
    { text: "box-beta is unreachable — try again when it's back", type: 'error', cls: 'refused' });
});
// The page loads CTMMachineLabel before this
// module, so a queued answer with no name names the peer word, never the ask's or the body's id.
test('a queued answer names the machine through the label helper, never an id', () => {
  globalThis.CTMMachineLabel = require('../public/js/core/machine-owner-label.js');
  try {
    const queued = { ok: true, status: 202, body: { ok: true, queued: true, machine: 'ctm-box-a-3456', id: 'approval:a1' } };
    const out = inbox.ownerAskOutcomeText(ask({ machineName: '', machine: 'ctm-box-a-3456' }), queued, {});
    assert.deepEqual(out, { text: 'Queued — applied when another machine is back.', type: 'success', cls: 'queued' });
    assert.equal(globalThis.CTMMachineLabel.looksLikeMachineId(out.text), false, 'a name, never an id');
    assert.ok(!out.text.includes('ctm-box-a-3456'), 'the raw id is never spoken');
  } finally {
    delete globalThis.CTMMachineLabel;
  }
});

test('an answer that lost the race, a moved menu, and an unknown code all say what happened', () => {
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'already_decided' }), {}),
    { text: 'Already answered', type: 'info', cls: 'refused' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'choice_stale' }), {}),
    { text: 'Menu changed — open the session to answer', type: 'info', cls: 'refused' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(400, { ok: false, error: 'invalid_decision' }), {}),
    { text: 'Menu changed — open the session to answer', type: 'info', cls: 'refused' });
  // An unknown code is shown, not guessed at — the owner gets the code and the next step.
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(400, { ok: false, error: 'session_not_live' }), {}),
    { text: "Couldn't apply your answer (session_not_live) — open the session", type: 'error', cls: 'refused' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(500, {}), {}),
    { text: "Couldn't apply your answer (500) — open the session", type: 'error', cls: 'refused' });
  // A missing result is unreadable, not fatal.
  assert.equal(inbox.ownerAskOutcomeText(ask({}), null, {}).type, 'error');
  assert.equal(inbox.ownerAskOutcomeText(null, fail(400, { ok: false, error: 'use_grant_card' }), {}).text,
    'Answer this on its grant card');
});

test('the outcome text never keeps the "Decided" / "Could not decide: <code>" wording', () => {
  const source = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-inbox.js'), 'utf8');
  assert.doesNotMatch(source, /'Decided'/);
  assert.doesNotMatch(source, /'Could not decide: '/);
  assert.doesNotMatch(source, /'Already decided'/);
  // The outcome notifier is the toast-only one: the four-surface waiting notice stays on `notify`.
  assert.match(source, /function defaultOwnerAskOutcomeNotify\(/);
});

// ===========================================================================================
// The local hide is temporary. Dropped when the frame stops listing the item, or
// after 60 s while it is still listed; kept (still hidden) inside that window.
// ===========================================================================================

test('pruneOwnerAskDecided drops a key the frame no longer lists, and one still listed after 60 s', () => {
  const stillListed = new Map([['instance-box-0002/approval:a1', NOW]]);
  assert.equal(inbox.pruneOwnerAskDecided(stillListed, mergedOf([ask({})]), NOW).size, 1, 'fresh: still hidden');
  assert.equal(inbox.pruneOwnerAskDecided(stillListed, mergedOf([ask({})]), NOW + 60001).size, 0,
    'still listed after a minute: the ask comes back');
  const gone = new Map([['instance-box-0002/approval:a1', NOW]]);
  assert.equal(inbox.pruneOwnerAskDecided(gone, mergedOf([]), NOW).size, 0, 'the frame no longer lists it');
  const other = new Map([['instance-box-0002/approval:a9', NOW]]);
  assert.equal(inbox.pruneOwnerAskDecided(other, mergedOf([ask({})]), NOW).size, 0,
    'a different item is listed: this key is not');
  // The 60 s boundary itself is still inside the window; unreadable inputs never throw.
  assert.equal(inbox.pruneOwnerAskDecided(new Map([['instance-box-0002/approval:a1', NOW]]), mergedOf([ask({})]), NOW + 60000).size, 1);
  assert.equal(inbox.pruneOwnerAskDecided(null, null, NaN).size, 0);
  assert.equal(inbox.OWNER_ASK_DECIDED_TTL_MS, 60000);
});

test('the mounted inbox re-shows an item the frame still lists once the local mark expires', async () => {
  let clock = NOW;
  let merged = mergedOf([ask({})]);
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged,
    fetchImpl: async () => jsonResponse(200, grantedBrowser()), now: () => clock,
    notify: () => {}, notifyOutcome: () => {}, isViewing: () => true,
  });
  mount.sync();
  panel.fire('click', clickEvent({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  }));
  await flush();
  await flush();
  assert.equal(panel.innerHTML.includes('data-owner-ask-item='), false, 'answered: hidden locally');
  assert.equal(root.hidden, true, 'and the pill goes with it');
  mount.sync();
  assert.equal(root.hidden, true, 'a frame inside the minute says nothing new');
  clock = NOW + 60001;
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/,
    'the still-open ask comes back instead of being hidden forever');
  assert.match(root.innerHTML, />1 ask</, 'and the pill counts it again');
  // A frame that stops listing an answered item drops the mark for good: nothing is left to prune.
  mount.decided.set('instance-box-0002/approval:a1', clock);
  merged = mergedOf([]);
  mount.sync();
  assert.equal(mount.decided.size, 0, 'the frame no longer lists it, so the local mark is gone');
  merged = mergedOf([ask({})]);
  mount.sync();
  assert.match(root.innerHTML, />1 ask</, 'and the ask renders on the next frame either way');
});

// ===========================================================================================
// A card-needing ask (no origin, or developer mode) keeps the row and offers the Machines page.
// ===========================================================================================

test('both card-needing codes are a sentence about the Machines page, not a failure', () => {
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(400, { ok: false, error: 'browser_ask_origin_missing' }), {}),
    { text: 'Choose which sites to allow on the Machines page', type: 'error', cls: 'refused' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'browser_ask_needs_card' }), {}),
    { text: 'This needs developer mode — allow it on the Machines page', type: 'error', cls: 'refused' });
  assert.equal(inbox.OWNER_ASK_GO_TO_MACHINES_LABEL, 'Go to Machines');
  // The page's Machines navigator is index.html's own `navTo('machines')`; a page without one offers none.
  assert.equal(typeof inbox.mountOwnerAskInbox({ root: fakeEl('span'), panel: fakeEl('div') }).decided.has, 'function');
});

test('a card-needing ask keeps the row, re-enables its buttons, and offers "Go to Machines"', async () => {
  const cases = [
    [400, 'browser_ask_origin_missing', 'Choose which sites to allow on the Machines page'],
    [409, 'browser_ask_needs_card', 'This needs developer mode — allow it on the Machines page'],
  ];
  for (const [status, code, sentence] of cases) {
    const panel = fakeEl('div');
    const notes = [];
    const visited = [];
    const mount = inbox.mountOwnerAskInbox({
      root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([ask({})]),
      fetchImpl: async () => jsonResponse(status, { ok: false, error: code }),
      now: () => NOW, isViewing: () => true, notify: () => {},
      goToMachines: () => () => { visited.push('machines'); return true; },
      notifyOutcome: (item, outcome, options) => notes.push({ outcome: outcome, options: options }),
    });
    mount.sync();
    const event = clickEvent({
      'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
    });
    panel.fire('click', event);
    await flush();
    await flush();

    assert.equal(notes.length, 1, code);
    assert.equal(notes[0].outcome.text, sentence, code);
    assert.equal(notes[0].outcome.type, 'error', code);
    assert.equal(notes[0].options.action.label, 'Go to Machines', `(${code}): the one place it is answered`);
    assert.equal(panel.innerHTML.includes('data-owner-ask-item="instance-box-0002/approval:a1"'), true,
      `${code}: the row stays — the ask was not answered`);
    assert.equal(event.node.disabled, false, `${code}: and the button comes back`);
    assert.equal(mount.decided.size, 0, `${code}: nothing was hidden for an answer that never landed`);
    notes[0].options.action.run();
    assert.deepEqual(visited, ['machines'], `${code}: the action opens the Machines page`);
  }
});

test('a page with no Machines navigator offers the sentence alone', async () => {
  const panel = fakeEl('div');
  const notes = [];
  inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([ask({})]),
    fetchImpl: async () => jsonResponse(409, { ok: false, error: 'browser_ask_needs_card' }),
    now: () => NOW, isViewing: () => true, notify: () => {}, notifyOutcome: (item, outcome, options) => notes.push(options),
    goToMachines: () => null,
  }).sync();
  panel.fire('click', clickEvent({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  }));
  await flush();
  await flush();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].action, null, 'no helper, no action');
});

test('only a card-needing code offers the Machines action', async () => {
  const panel = fakeEl('div');
  const notes = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([ask({})]),
    fetchImpl: async () => jsonResponse(400, { ok: false, error: 'not_decidable' }),
    now: () => NOW, isViewing: () => true, notify: () => {},
    goToMachines: () => () => true,
    notifyOutcome: (item, outcome, options) => notes.push({ text: outcome.text, action: options.action }),
  });
  mount.sync();
  panel.fire('click', clickEvent({
    'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  }));
  await flush();
  await flush();
  assert.deepEqual(notes, [{ text: 'Open the session to answer', action: null }]);
});

// ===========================================================================================
// An ask the server no longer holds is an ERROR, never "Already answered".
//
// If an ask is allowed long after it was raised, the serving box may already have pruned it: the
// route then answers `409 {error:'already_decided'}` and this function rendered "Already answered"
// (type `info`) — which the surfaces read as settled and DROPPED the row. The surface looked like
// success while nothing was granted. The route now distinguishes the two:
// `ask_expired` (no row, no tombstone) and `already_decided` with `outcome:'expired'` both carry the
// server's own `message` and are surfaced as an ERROR; an allow/deny tombstone is still `info`.
// ===========================================================================================

test('`ask_expired` is an error carrying the server\'s own sentence, never "Already answered"', () => {
  const gone = "This ask is no longer open on box-beta; the agent's next call will raise a new one";
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'ask_expired', message: gone }), {}),
    { text: gone, type: 'error', cls: 'refused' }, 'the server names the machine and the next step — shown verbatim');
  // A server that sends no message still says what happened, in the same type.
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'ask_expired' }), {}),
    { text: 'This ask expired — the agent will ask again', type: 'error', cls: 'refused' });
  // A tombstone that says the ask EXPIRED reads exactly like `ask_expired` — the same case.
  assert.deepEqual(
    inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'already_decided', outcome: 'expired', message: gone }), {}),
    { text: gone, type: 'error', cls: 'refused' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'already_decided', outcome: 'expired' }), {}),
    { text: 'This ask expired — the agent will ask again', type: 'error', cls: 'refused' });
});

test('an allow/deny tombstone names what happened; a bare 409 keeps "Already answered"', () => {
  const decided = (outcome) => inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'already_decided', outcome: outcome }), {});
  assert.deepEqual(decided('allow'), { text: 'Already allowed', type: 'info', cls: 'applied' });
  assert.deepEqual(decided('deny'), { text: 'Already denied', type: 'info', cls: 'applied' });
  // No outcome at all (an older server, or a status-409 with no body code) is unchanged: an info line.
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, { ok: false, error: 'already_decided' }), {}),
    { text: 'Already answered', type: 'info', cls: 'refused' });
  assert.deepEqual(inbox.ownerAskOutcomeText(ask({}), fail(409, {}), {}), { text: 'Already answered', type: 'info', cls: 'refused' });
});

test('the inbox keeps the row for an expired 409 and shows the error, and drops it for a settled 409', async () => {
  const cases = [
    [409, { ok: false, error: 'ask_expired', message: "This ask is no longer open on box-beta" },
      "This ask is no longer open on box-beta", 'error', 'refused', 'the expired ask keeps its row'],
    [409, { ok: false, error: 'already_decided', outcome: 'expired' },
      'This ask expired — the agent will ask again', 'error', 'refused', 'an expired tombstone keeps the row too'],
    [409, { ok: false, error: 'already_decided', outcome: 'allow' },
      'Already allowed', 'info', 'applied', 'a real allow is settled — the row can go'],
  ];
  for (const [status, body, sentence, type, cls, why] of cases) {
    const panel = fakeEl('div');
    const notes = [];
    const mount = inbox.mountOwnerAskInbox({
      root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([ask({})]),
      fetchImpl: async () => jsonResponse(status, body),
      now: () => NOW, isViewing: () => true, notify: () => {},
      notifyOutcome: (item, outcome) => notes.push(outcome),
    });
    mount.sync();
    const event = clickEvent({
      'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
    });
    panel.fire('click', event);
    await flush();
    await flush();

    assert.equal(notes.length, 1, why);
    assert.deepEqual(notes[0], { text: sentence, type: type, cls: cls }, why);
    const kept = panel.innerHTML.includes('data-owner-ask-item="instance-box-0002/approval:a1"');
    assert.equal(kept, type === 'error', `${why} (row kept: ${kept})`);
    assert.equal(mount.decided.size, type === 'error' ? 0 : 1, `${why} (local hide entries)`);
    // Only a settled answer re-enables nothing; an error leaves the button usable for a retry.
    assert.equal(event.node.disabled, type !== 'error', `${why} (button re-enabled: ${type === 'error'})`);
  }
});

// ===========================================================================================
// The queued row.
//
// These four lived in tests/owner-asks-inbox.test.js and moved here whole: that file is on the
// 1500-line file-size cap, and this is the sibling client test file that already
// mounts the inbox, so the queued-row block landed with the module that renders it.
// ===========================================================================================

/** The one machine these tests work against: unreachable, and carrying the hub's own `queued` list. */
function staleMergedOf(asks, queued) {
  return { at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', stale: true, queued: queued }], asks: asks };
}

/** `expiresAt` as the row prints it — the reader's own HH:MM, exactly as `queuedRowHtml` does. */
function hhmmOf(ms) {
  return String(new Date(ms).getHours()).padStart(2, '0') + ':' + String(new Date(ms).getMinutes()).padStart(2, '0');
}

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options) => { calls.push({ url: url, options: options }); return handler(url, options); };
  impl.calls = calls;
  return impl;
}

/** A decision click that reaches the panel's one delegated listener. */
function decisionEvent(decision, id) {
  return clickEvent({ 'data-owner-ask-decision': decision, 'data-owner-ask-machine': BOX, 'data-owner-ask-id': id });
}

test('the hub\'s own `queued` list renders the row on any client, with no click here', () => {
  const expiresAt = 1_700_000_600_000;
  const html = inbox.renderOwnerAskInbox(staleMergedOf([ask({})],
    [{ id: 'approval:a1', decision: 'allow', ttlSec: 28800, always: false, queuedAt: 1_700_000_000_000, expiresAt: expiresAt }]), {});
  assert.match(html, /data-owner-ask-queued="1"/);
  assert.ok(html.includes('Queued — Allow 8 h will apply when box-beta is back (until ' + hhmmOf(expiresAt) + ')'),
    'the row names the answer, the machine and the until-time');
  assert.match(html, /data-owner-ask-decision="cancel-queued"/);
  assert.doesNotMatch(html, /data-owner-ask-decision="allow"/, 'the card buttons are replaced by the row');
  // A denial names itself. on a LIVE machine the row says what is HAPPENING —
  // "Sending…" — rather than a promise that it will apply later.
  const denied = inbox.renderOwnerAskInbox({
    at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', stale: false,
      queued: [{ id: 'approval:a1', decision: 'deny', ttlSec: null, always: false, queuedAt: 1, expiresAt: 0 }] }],
    asks: [ask({})],
  }, {});
  assert.ok(denied.includes('Sending… Deny to box-beta<'), 'a live machine sends, it does not promise');
  assert.doesNotMatch(denied, /is back/);
  // …and on a machine the hub cannot reach it keeps the promise, dropping the parenthetical an entry with
  // no readable until-time would otherwise have to guess.
  const held = inbox.renderOwnerAskInbox({
    at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', reach: 'link_down',
      queued: [{ id: 'approval:a1', decision: 'deny', ttlSec: null, always: false, queuedAt: 1, expiresAt: 0 }] }],
    asks: [ask({})],
  }, {});
  assert.ok(held.includes('Queued — Deny will apply when box-beta is back<'), 'no until-time when the hub named none');
});

test('a 202 renders the queued row with the until-time and a Cancel, and says "Queued"', async () => {
  const expiresAt = 1_700_000_900_000;
  const fetches = fakeFetch(async () => jsonResponse(202,
    { ok: true, queued: true, machine: BOX, id: 'approval:a1', expiresAt: expiresAt }));
  const panel = fakeEl('div');
  const notes = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => staleMergedOf([ask({})], []),
    fetchImpl: fetches, now: () => NOW, isViewing: () => false, notify: () => {},
    notifyOutcome: (item, outcome, options) => notes.push({ id: item && item.id, message: outcome.text, type: outcome.type, kind: options && options.kind }),
  });
  mount.sync();
  panel.fire('click', decisionEvent('allow', 'approval:a1'));
  await flush();
  await flush();

  assert.equal(fetches.calls.length, 1, 'one decide POST');
  assert.equal(fetches.calls[0].options.body, '{"machine":"instance-box-0002","id":"approval:a1","decision":"allow"}');
  // The card STAYS (nothing was granted) and shows the queued row instead of its decision buttons.
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/);
  assert.match(panel.innerHTML, /data-owner-ask-queued="1"/);
  assert.ok(panel.innerHTML.includes('Queued — Allow will apply when box-beta is back (until ' + hhmmOf(expiresAt) + ')'));
  assert.match(panel.innerHTML, /data-owner-ask-decision="cancel-queued" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="approval:a1">Cancel<\/button>/);
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-decision="allow"/, 'the card buttons are replaced by the row');
  // The sentence says QUEUED, never "Allowed" — the promise, not the grant.
  assert.deepEqual(notes.filter((note) => note.kind === 'decision'),
    [{ id: 'approval:a1', message: 'Queued — applied when box-beta is back.', type: 'success', kind: 'decision' }]);
});

test('Cancel posts {machine,id,cancelQueued:true} and brings the card\'s own buttons back', async () => {
  const fetches = fakeFetch(async (url, options) => {
    const body = JSON.parse(options.body);
    return body.cancelQueued === true
      ? jsonResponse(200, { ok: true, cancelled: true })
      : jsonResponse(202, { ok: true, queued: true, machine: BOX, id: body.id, expiresAt: 1_700_000_900_000 });
  });
  const panel = fakeEl('div');
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => staleMergedOf([ask({})], []),
    fetchImpl: fetches, now: () => NOW, isViewing: () => false, notify: () => {}, notifyOutcome: () => {},
  });
  mount.sync();
  panel.fire('click', decisionEvent('allow', 'approval:a1'));
  await flush();
  await flush();
  assert.match(panel.innerHTML, /data-owner-ask-queued="1"/);

  panel.fire('click', decisionEvent('cancel-queued', 'approval:a1'));
  await flush();
  await flush();

  assert.equal(fetches.calls.length, 2);
  assert.equal(fetches.calls[1].options.body, '{"machine":"instance-box-0002","id":"approval:a1","cancelQueued":true}',
    'no `decision` field at all');
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-queued="1"/);
  assert.match(panel.innerHTML, /data-owner-ask-decision="allow" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="approval:a1"/);
  assert.match(panel.innerHTML, /data-owner-ask-decision="deny" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="approval:a1"/);
});

test('an entry that leaves `queued` while the card is open says the answer could not be delivered', () => {
  const machine = { machine: BOX, machineName: 'box-beta', stale: true,
    queued: [{ id: 'approval:a1', decision: 'allow', ttlSec: null, always: false, queuedAt: 1, expiresAt: 1_700_000_600_000 }] };
  const merged = { at: NOW, machines: [machine], asks: [ask({})] };
  const panel = fakeEl('div');
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => merged,
    fetchImpl: fakeFetch(async () => jsonResponse(200, {})), now: () => NOW, isViewing: () => false,
    notify: () => {}, notifyOutcome: () => {},
  });
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-queued="1"/, 'the hub listed it, so the row shows');

  // The hub releases the entry with the ask still open (refused / expired_undelivered / moot): one line,
  // and the card's own buttons are live again.
  machine.queued = [];
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-undelivered="1">Your answer could not be delivered — decide again\.<\/div>/);
  assert.match(panel.innerHTML, /data-owner-ask-decision="allow"/);
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-queued="1"/);

  // The line is kept in client state — a later frame with no queued row for that id still shows it.
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-undelivered="1"/);
});

// ===========================================================================================
// Outcome-class meta-test: every
// decide result maps to exactly one class. The phone's passkey step-up ceremony was removed,
// so a `step_up_required` code is no longer special-cased — it reads as a plain refusal.
// ===========================================================================================

test('a 403 step_up_required is no longer special-cased: it reads as a plain refusal', () => {
  const outcome = inbox.ownerAskOutcomeText(ask({}), fail(403, { ok: false, error: 'step_up_required' }), {});
  assert.equal(outcome.cls, 'refused', 'still one of the three outcome classes');
  assert.equal(outcome.type, 'error');
  assert.doesNotMatch(outcome.text, /passkey/i, 'the phone no longer offers a passkey ceremony here');
  // The coordinator's own owner_* wall keeps its own sentence (its next step is different — wait for the
  // hub, not re-tap).
  const wall = inbox.ownerAskOutcomeText(ask({}), fail(403, { ok: false, error: 'owner_required' }), {});
  assert.equal(wall.cls, 'refused');
  assert.notEqual(wall.text, outcome.text, 'a bare owner_* 403 keeps its own sentence');
});

test('meta-test: every decide status/code pair is one of the three classes with a non-empty sentence', () => {
  const CLASSES = ['applied', 'queued', 'refused'];
  // Enumerated from lib/owner-asks-decide.js exits, lib/auth-rules/parts/01-rule.js codes, the transport
  // codes and the client's own local refusals. Each row: [label, result].
  const CASES = [
    ['200 applied', ok({ ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'browser', origins: ['https://github.com'], ttlSec: 3600 } })],
    ['200 bare resolved', ok({ ok: true, state: 'resolved' })],
    ['200 deny', ok({ ok: true, state: 'resolved', decision: 'deny' })],
    ['202 queued', ok({ ok: true, queued: true, machine: BOX, id: 'approval:a1', expiresAt: NOW + 900000 })],
    ['400 machine_required', fail(400, { ok: false, error: 'machine_required' })],
    ['400 id_required', fail(400, { ok: false, error: 'id_required' })],
    ['400 invalid_decision', fail(400, { ok: false, error: 'invalid_decision' })],
    ['400 value_required', fail(400, { ok: false, error: 'value_required' })],
    ['401 unauthorized', fail(401, { ok: false, error: 'unauthorized' })],
    ['403 owner_required', fail(403, { ok: false, error: 'owner_required' })],
    ['403 step_up_required', fail(403, { ok: false, error: 'step_up_required' })],
    ['403 insufficient_scope', fail(403, { ok: false, error: 'insufficient_scope' })],
    ['403 reach_not_allowed', fail(403, { ok: false, error: 'reach_not_allowed' })],
    ['409 already_decided allow', fail(409, { ok: false, error: 'already_decided', outcome: 'allow' })],
    ['409 already_decided deny', fail(409, { ok: false, error: 'already_decided', outcome: 'deny' })],
    ['409 already_decided expired', fail(409, { ok: false, error: 'already_decided', outcome: 'expired' })],
    ['409 ask_expired', fail(409, { ok: false, error: 'ask_expired', message: 'This ask is no longer open on box-beta' })],
    ['409 derived_not_decidable', fail(409, { ok: false, error: 'derived_not_decidable' })],
    ['413 too_large', fail(413, { ok: false, error: 'too_large' })],
    ['429 rate_limited', fail(429, { ok: false, error: 'rate_limited' })],
    ['500 internal', fail(500, { ok: false, error: 'internal' })],
    ['502 owner_refused_relay', fail(502, { ok: false, error: 'owner_refused_relay', machine: BOX, machineName: 'box-beta', upstream: { error: 'refused' } })],
    ['503 machine_unreachable', fail(503, { ok: false, error: 'machine_unreachable', machineName: 'box-beta' })],
    ['503 machine_tls_handshake_timeout', fail(503, { ok: false, error: 'machine_tls_handshake_timeout', machineName: 'box-beta' })],
    ['503 owner_asks_unavailable', fail(503, { ok: false, error: 'owner_asks_unavailable' })],
    ['0 action_timeout', fail(0, { ok: false, error: 'action_timeout' })],
    ['0 action_aborted', fail(0, { ok: false, error: 'action_aborted' })],
    ['0 private_scope_changed', fail(0, { ok: false, error: 'private_scope_changed' })],
    ['0 not_installed', fail(0, { ok: false, error: 'not_installed' })],
  ];
  for (const [label, result] of CASES) {
    const outcome = inbox.ownerAskOutcomeText(ask({}), result, {});
    assert.ok(CLASSES.includes(outcome.cls), `${label}: cls must be one of ${CLASSES.join('/')} (got ${outcome.cls})`);
    assert.equal(typeof outcome.text, 'string', `${label}: text must be a string`);
    assert.ok(outcome.text.trim().length > 0, `${label}: text must not be empty`);
    // Never a bare code-only sentence: the raw code must not BE the whole message.
    const code = result.body && result.body.error;
    if (code) assert.notEqual(outcome.text.trim(), code, `${label}: the sentence must not be just the code`);
    // The SAME table for an
    // ACCESS ask — every row still one class with a sentence, and no row may send it to "open the session".
    // An access ask is answered on its own card; a session cannot approve it, so that next step is wrong for
    // it even where it is right for an approval (the generic hint, and the menu-changed sentence).
    const accessOutcome = inbox.ownerAskOutcomeText(ask({ kind: 'access' }), result, {});
    assert.ok(CLASSES.includes(accessOutcome.cls), `${label}: access cls must be one of ${CLASSES.join('/')} (got ${accessOutcome.cls})`);
    assert.ok(accessOutcome.text.trim().length > 0, `${label}: access text must not be empty`);
    assert.doesNotMatch(accessOutcome.text, /open the session/i, `${label}an access ask is never sent to a session`);
  }
});
