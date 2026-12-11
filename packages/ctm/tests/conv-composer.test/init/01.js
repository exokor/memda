'use strict';
const S = require('../state');
const pmatchesSelector = require('../parts/01-matches-selector');
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');


// @test-inputs: ../../../public/js/terminal/conv-composer.js ../../../public/js/terminal/conv-only-session.js ../../../public/js/agent-ui-primitives.js ../../../public/js/core/client-platform.js ../../../public/js/send-refusal-copy.js ../../../public/js/session-phase.js ../../../public/js/stream-view.js ../../../public/index.html ../../../public/css/app.css ../../../public/m/app.js ../../../public/m/command-outcome-policy.js ../../../public/m/principal-access.js ../../../public/m/delivery-status-copy.js

// The ONE desktop Conv composer.
//
// one send call: window.submitPrompt(sessionId, wireText, { source:'web', attachments, clientMessageId })
// one clientMessageId per press; a press while a submit is pending never reaches submitPrompt again
// a refusal or a throw restores the text and keeps the images attached; pending clears in `finally`
// footer.agent-ui-composer.conv-composer appended to the container, idempotent per className
// ensure(sessionId, container, opts) / sync / setVisible exist; the conv-only call site's options hold
// the default composer seeds/persists/clears 'ctm.convComposerDraft.<sessionId>'; conv-only never does
//
// public/js/terminal/conv-composer.js is a classic script: it reads `window.*`, `state`, `toast`, `send`
// `AgentUIPrimitives` and `_sessionClientCapsFor` from the global scope. This file installs the same globals
// and drives the composer through its REAL handlers (the textarea's keydown, the primary button's click, the
// hidden file input's change) — the shape tests/agent-ui-primitives-parity.test.js uses, extended with the
// `:scope > .class` / compound `.a.b` descendant matching the module queries with.
//
// No file is over its line budget (AGENTS.md): a shim, not a copy of the module.




{ const __split_t = require('node:fs'); S.readFileSync = __split_t.readFileSync; }

S.ROOT = path.join(S.__dirname, '..');
S.convComposer = require('../../../public/js/terminal/conv-composer.js');
S.AgentUIPrimitives = require('../../../public/js/agent-ui-primitives');
S.CtmClientPlatform = require('../../../public/js/core/client-platform.js');
// The desktop composer writes to the
// ONE durable prompt outbox first, and the generic drain (the phone's remoteOutbox twin) transports it.
// Both are classic scripts reading `window.*` at call time, so requiring them here gives the harness the
// Node API to install as the browser global in setup().
S.PromptOutboxFactory = require('../../../public/js/prompt-outbox.js');
S.PromptOutboxDrain = require('../../../public/js/prompt-outbox-drain.js');
// The gate's own predicate (public/js/session-phase.js:85-91) — the module reads the global the
// browser installs; the test gives it the real Node export instead of a stub.
S.SessionPhase = require('../../../public/js/session-phase.js');
// Merged into this suite so the tree grows one test file, not two.
S.sendRefusalCopy = require('../../../public/js/send-refusal-copy.js');
// The phone's UMD modules install a browser-global instance when `window.document` already exists.
// Require them HERE, before this file sets `global.window = global` below, so they resolve as their
// Node exports and the phone-formatter harness is not tripped by the DOM shim this file installs.
S.phonePrincipalAccess = require('../../../public/m/principal-access');
S.phoneCommandOutcomePolicy = require('../../../public/m/command-outcome-policy');
S.phoneDeliveryStatusCopy = require('../../../public/m/delivery-status-copy');

// ============================================================================
// Globals the classic script reads. Set once; each test resets what it uses.
// ============================================================================
S.capsById = new Map();
S.toasts = [];
S.submittedPrompts = [];
S.documentShim = null;

global.window = global;
global.AgentUIPrimitives = S.AgentUIPrimitives;
global.CtmClientPlatform = S.CtmClientPlatform;
global.state = { sessions: new Map(), token: 'test-token' };
global._sessionClientCapsFor = (id) => S.capsById.get(id) || null;
global.toast = (message, options) => { S.toasts.push({ message, options }); };

// Hermetic timers: the outbox arms ack/retry timers and the drain arms ONE self-rescheduling
// redrain timer. Drop both after every test so a row queued here can never drain inside the next one.
test.afterEach(() => {
  S.PromptOutboxDrain.dispose();
  if (window.CTMPromptOutbox && typeof window.CTMPromptOutbox.dispose === 'function') window.CTMPromptOutbox.dispose();
});

// ============================================================================
// The API surface and the element it mounts.
// ============================================================================
test('ensure mounts footer.agent-ui-composer.conv-composer into the container, idempotent per className', () => {
  const { container } = pmatchesSelector.setup();
  const host = container();
  const composer = S.convComposer.ensure('s-mount', host, {});
  assert.ok(composer, 'ensure returns the composer element');
  assert.equal(composer.tagName, 'FOOTER');
  assert.equal(composer.className, 'agent-ui-composer conv-composer', 'the element is a direct child of .term-container');
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0], composer);
  assert.equal(S.convComposer.ensure('s-mount', host, {}), composer, 'a second call returns the same node');
  assert.equal(host.children.length, 1, 'and never appends a second composer');
  assert.equal(S.convComposer.ensure('s-mount', host, { className: 'conv-only-composer' }).className,
    'agent-ui-composer conv-only-composer', 'a different className mounts its own element');
  assert.equal(host.children.length, 2);
  assert.equal(typeof S.convComposer.sync, 'function', 'sync exists');
  assert.equal(typeof S.convComposer.setVisible, 'function', 'setVisible exists');
  assert.equal(typeof S.convComposer.mountForSession, 'function', 'mountForSession exists');
  assert.equal(window.CTMConvComposer.ensure, S.convComposer.ensure, 'the browser global and the module share one implementation');
  assert.ok(Object.isFrozen(window.CTMConvComposer), 'the browser global is frozen');
  assert.deepEqual(Object.keys(window.CTMConvComposer).sort(),
    ['classifySubmitOutcome', 'ensure', 'mountForSession', 'setVisible', 'sync'],
    'the browser global exposes exactly the API; classifySubmitOutcome is public (the drain reads it)');
  assert.equal(S.convComposer.ensure(null, host), null, 'no sessionId → no composer');
  assert.equal(S.convComposer.ensure('s-mount', null), null, 'no container → no composer');
});

test('setVisible hides without destroying (the draft survives a toggle); sync is safe on an unknown session', () => {
  const { container } = pmatchesSelector.setup();
  const host = container();
  const composer = S.convComposer.ensure('s-vis', host, {});
  S.convComposer.setVisible('s-vis', false);
  assert.equal(composer.style.display, 'none');
  assert.equal(host.children[0], composer, 'hiding never removes the node');
  S.convComposer.setVisible('s-vis', true);
  assert.equal(composer.style.display, '');
  S.convComposer.setVisible('s-vis', true, { focus: true });
  assert.equal(composer.input.focused, true, 'only a focus:true switch moves focus');
  composer.input.focused = false;
  S.convComposer.setVisible('s-vis', true);
  assert.equal(composer.input.focused, false, 'a plain show never moves focus');
  assert.doesNotThrow(() => S.convComposer.setVisible('no-such-session', true));
  assert.doesNotThrow(() => S.convComposer.sync('no-such-session'));
  assert.doesNotThrow(() => S.convComposer.sync('s-vis'));
});

test('sync applies the session running state; an idle composer is left alone', () => {
  const { container } = pmatchesSelector.setup();
  const composer = S.convComposer.ensure('s-sync', container(), {});
  global._conversationSessionIsRunning = (id) => id === 's-sync';
  S.convComposer.sync('s-sync');
  assert.equal(composer.primaryButton.dataset.sendMode, 'queue');
  assert.equal(composer.primaryButton.textContent, 'Queue');
  global._conversationSessionIsRunning = () => false;
  S.convComposer.sync('s-sync');
  assert.equal(composer.primaryButton.dataset.sendMode, 'send');
  assert.equal(composer.primaryButton.textContent, 'Send');
});

// ============================================================================
// The acceptance criteria of design plus the sync gate.
// ============================================================================

test('a Conv view mounts exactly one composer for every session shape (remote row, caps unknown, conv-only, hidden bar)', () => {
  const { container } = pmatchesSelector.setup();
  // A session whose row lives on ANOTHER machine (meta.machine set) still gets the composer — the
  // report. Capabilities do not gate the mount any more.
  S.capsById.set('s-remote-row', { surfaces: { cli: { available: true }, conv: { available: true } } });
  state.sessions.set('s-remote-row', { meta: { machine: 'pool-b' } });
  const remoteHost = container();
  const remoteComposer = S.convComposer.mountForSession('s-remote-row', remoteHost, container());
  assert.ok(remoteComposer, 'a remote-machine row still mounts a composer');
  assert.equal(remoteHost.querySelectorAll('.conv-composer').length, 1, 'exactly one .conv-composer');
  assert.equal(S.convComposer.mountForSession('s-remote-row', remoteHost, container()), remoteComposer, 'idempotent');

  // Caps UNKNOWN (the client has not resolved the capability table yet) — mounted all the same.
  const unknownHost = container();
  state.sessions.set('s-caps-unknown', {});
  assert.ok(S.convComposer.mountForSession('s-caps-unknown', unknownHost, container()),
    'an unresolved capability row never removes the composer');
  assert.equal(unknownHost.querySelectorAll('.conv-composer').length, 1);

  // A hidden slow-link bar node in the pane no longer blocks the mount (the bar steps aside in Conv).
  const barHost = container();
  const bar = container();
  bar.className = 'ctm-box-composer';
  bar.style.display = 'none';
  barHost.appendChild(bar);
  state.sessions.set('s-bar', {});
  assert.ok(S.convComposer.mountForSession('s-bar', barHost, container()), 'a hidden bar does not block the mount');
  assert.equal(barHost.querySelectorAll('.conv-composer').length, 1, 'one composer beside the bar');

  // A conv-only (dsh) session keeps its OWN class through the same entry: one node, never a .conv-composer.
  S.capsById.set('s-dsh', { surfaces: { cli: { available: false }, conv: { available: true } } });
  state.sessions.set('s-dsh', { _convOnly: true });
  const dshHost = container();
  const dshComposer = S.convComposer.mountForSession('s-dsh', dshHost, container());
  assert.ok(dshComposer, 'a conv-only session mounts through the same entry');
  assert.equal(dshHost.querySelectorAll('.conv-only-composer').length, 1);
  assert.equal(dshHost.querySelectorAll('.conv-composer').length, 0, 'one composer, not two');

  // The mount gate is GONE: pin the removals so a later edit cannot silently reinstate them.
  const module = S.readFileSync(path.join(S.ROOT, 'public/js/terminal/conv-composer.js'), 'utf8');
  const mountBody = module.slice(module.indexOf('function mountForSession'), module.indexOf('function sync('));
  assert.doesNotMatch(mountBody, /cli\.available === true/, 'caps no longer gate the mount');
  assert.doesNotMatch(mountBody, /conv\.available === true/, 'caps no longer gate the mount');
  assert.doesNotMatch(mountBody, /querySelector\('\.ctm-box-composer'\)/, 'the slow-link bar no longer gates the mount');
  // stream-view.js keeps the single size-frozen one-line call on the conversation path.
  const source = S.readFileSync(path.join(S.ROOT, 'public/js/stream-view.js'), 'utf8');
  assert.match(source, /window\.CTMConvComposer\.mountForSession\(sessionId, container, convView\)/,
    'setSessionView mounts through the module in one short call');
});

test('box-composer shouldShow is false in the Conv view and unchanged in Terminal', () => {
  const boxComposer = require('../../../public/js/terminal/box-composer.js');
  const row = { id: 's-1', meta: { machine: 'pool-b' } };
  const tier = { tier: 'down' };
  // On the conversation surface the bar steps aside whatever the tier says.
  assert.equal(boxComposer.shouldShow(row, tier, 'conv', 'conv'), false, 'no bar in the Conv view');
  assert.equal(boxComposer.shouldShow(row, tier, 'conv', 'conversation'), false, 'both spellings of the Conv surface');
  // The Terminal view keeps its own decision — a down tier still opens the bar.
  assert.equal(boxComposer.shouldShow(row, tier, 'cli', 'cli'), true, 'the bar still shows in Terminal');
});

test('mountForSession sets the convView styles and observes the composer exactly once', () => {
  const { container } = pmatchesSelector.setup();
  const observed = [];
  global.ResizeObserver = class { constructor(cb) { this.cb = cb; observed.push(this); } observe(el) { this.el = el; } disconnect() { this.disconnected = true; } };
  S.capsById.set('s-mount-ro', { surfaces: { cli: { available: true }, conv: { available: true } } });
  state.sessions.set('s-mount-ro', {});
  const host = container();
  const convView = container();
  convView.scrollTop = 0; convView.scrollHeight = 500;
  global._conversationScrollNearBottom = (el) => el === convView;
  const composer = S.convComposer.mountForSession('s-mount-ro', host, convView);
  assert.equal(convView.style.flex, '1 1 auto', 'the history takes the remaining space');
  assert.equal(convView.style.minHeight, '0');
  assert.equal(convView.style.height, 'auto', 'the inline height:100% is replaced');
  assert.equal(observed.length, 1, 'one ResizeObserver per container');
  assert.equal(observed[0].el, composer, 'it observes the composer');
  observed[0].cb();
  assert.equal(convView.scrollTop, 500, 'growth re-applies stick-to-bottom while following');
  global._conversationScrollNearBottom = () => false;
  convView.scrollTop = 0;
  observed[0].cb();
  assert.equal(convView.scrollTop, 0, 'not following ⇒ no scroll jump');
  // Idempotent: a second mount never adds a second observer.
  assert.equal(S.convComposer.mountForSession('s-mount-ro', host, convView), composer);
  assert.equal(observed.length, 1);
  // A box-composer bar node in the pane no longer refuses the mount.
  S.capsById.set('s-box', { surfaces: { cli: { available: true }, conv: { available: true } } });
  state.sessions.set('s-box', {});
  const boxHost = container();
  boxHost.appendChild(container());
  boxHost.children[0].className = 'ctm-box-composer';
  assert.ok(S.convComposer.mountForSession('s-box', boxHost, container()), 'the Conv composer mounts beside the bar');

  // The mount no longer reads capabilities at all — every shape mounts (mountForSession is
  // "never null for a real pane"). Only a missing id or container refuses.
  const mounts = (id, caps) => {
    S.capsById.set(id, caps);
    state.sessions.set(id, {});
    const host = container();
    const mounted = S.convComposer.mountForSession(id, host, container());
    assert.ok(mounted, `${id} mounts`);
    assert.equal(host.querySelectorAll('.conv-composer').length, 1, `${id} mounts exactly one`);
  };
  mounts('s-no-caps', null);
  mounts('s-cli-off', { surfaces: { cli: { available: false }, conv: { available: true } } });
  mounts('s-conv-off', { surfaces: { cli: { available: true }, conv: { available: false } } });
  assert.equal(S.convComposer.mountForSession('', container(), container()), null, 'no sessionId → null');
  assert.equal(S.convComposer.mountForSession('s-mount-ro', null, container()), null, 'no container → null');
  // A null convView still mounts the node; only the styling is skipped.
  S.capsById.set('s-no-convview', { surfaces: { cli: { available: true }, conv: { available: true } } });
  state.sessions.set('s-no-convview', {});
  assert.ok(S.convComposer.mountForSession('s-no-convview', container(), null), 'mounts without a convView');
});

test('sync(undefined) is a silent no-op — the old `._id ||` form left the notice stuck with every id unset', () => {
  const { container } = pmatchesSelector.setup();
  global.SessionPhase = S.SessionPhase;
  state.sessions.set('s-idless', { _waitingForInput: true, _waitingReason: 'approval', meta: { label: 'Claude' } });
  const composer = S.convComposer.ensure('s-idless', container(), {});
  S.convComposer.sync('s-idless');
  const notice = composer.querySelector('.conv-composer-waiting');
  assert.equal(notice.hidden, false, 'the notice shows');
  // The bug: a sync with the wrong (undefined) id finds no entry and cannot clear the notice.
  assert.doesNotThrow(() => S.convComposer.sync(undefined));
  assert.equal(composer.querySelector('.conv-composer-waiting').hidden, false, 'sync(undefined) cannot clear it — the fix must pass a real id');
  state.sessions.get('s-idless')._waitingForInput = false;
  S.convComposer.sync('s-idless');
  assert.equal(notice.hidden, true, 'a real id clears it');
});

test('no Conv sync call site uses the unset `._id ||` — every site passes an in-scope, guaranteed id', () => {
  const source = S.readFileSync(path.join(S.ROOT, 'public/index.html'), 'utf8');
  // `_id` is only assigned on the createTerminal entry, so `s._id || s.id` can be undefined at the
  // sessions-list/activity sites and then silently no-op. Each site must name a guaranteed id.
  assert.doesNotMatch(source, /CTMConvComposer\.sync\([^)]*\._id/, 'no sync call site uses `._id ||`');
  for (const call of [
    'window.CTMConvComposer.sync(msg.id)',
    'window.CTMConvComposer.sync(sess.id)',
    'window.CTMConvComposer.sync(id)',
  ]) {
    assert.ok(source.includes(call), `a sync call site is the guaranteed form: ${call}`);
  }
  assert.ok(source.includes('window.CTMConvComposer.sync(sessionId)'), 'clearWaitingState passes its sessionId');
});

test('the wait notice names the provider — "Codex …" for a Codex session, "Claude …" for a Claude session', () => {
  const { container } = pmatchesSelector.setup();
  global.SessionPhase = S.SessionPhase;
  global._clientAgentTypeForSession = (s) => (s && s.meta && s.meta.cmd) || '';
  for (const [id, cmd, label] of [['s-codex', 'codex', 'Codex'], ['s-claude-lbl', 'claude', 'Claude']]) {
    state.sessions.set(id, { _waitingForInput: true, _waitingReason: 'approval', meta: { cmd, label: 'Fix the cache bug' } });
    const composer = S.convComposer.ensure(id, container(), {});
    S.convComposer.sync(id);
    assert.match(composer.querySelector('.conv-composer-waiting-text').textContent,
      new RegExp('^' + label + ' is waiting on a choice in the terminal\\.'),
      `${cmd} renders as "${label}" (the provider, never the session title)`);
  }
});

test('two Enter presses inside one tick (well under 50 ms) produce exactly one row and one submitPrompt call', async () => {
  const { container } = pmatchesSelector.setup();
  let release = () => {};
  window.submitPrompt = (id, text, options) => { S.submittedPrompts.push({ id, text, options }); return new Promise((resolve) => { release = resolve; }); };
  const composer = S.convComposer.ensure('s-double', container(), {});
  composer.input.value = 'once';
  pmatchesSelector.pressEnter(composer);
  composer.input.value = 'twice';
  pmatchesSelector.pressEnter(composer); // same tick, so within any sub-50 ms window
  assert.equal(pmatchesSelector.outboxRows('s-double').length, 1, 'the second press is locked out before the first await');
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1, 'exactly one transport call');
  release({ ok: true, status: 'sent' });
  await pmatchesSelector.settle();
});

test('a blocking menu blocks Enter and Send, keeps the textarea editable, shows the notice, and Open Term switches to Term', async () => {
  const { container } = pmatchesSelector.setup();
  global.SessionPhase = S.SessionPhase;
  const views = [];
  global.setSessionView = (id, view) => { views.push([id, view]); };
  state.sessions.set('s-menu', { _waitingForInput: true, _waitingReason: 'approval', meta: { label: 'Claude' } });
  const composer = S.convComposer.ensure('s-menu', container(), {});
  S.convComposer.sync('s-menu');

  assert.equal(composer.primaryButton.disabled, true, 'Send is disabled while blocked');
  const notice = composer.querySelector('.conv-composer-waiting');
  assert.equal(notice.hidden, false, 'the wait notice shows');
  assert.match(composer.querySelector('.conv-composer-waiting-text').textContent,
    /^Claude is waiting on a choice in the terminal\./);

  // Typing stays enabled: the textarea is never disabled/readonly and keeps the draft.
  assert.notEqual(composer.input.disabled, true);
  assert.notEqual(composer.input.readOnly, true);
  composer.input.value = 'typed while the menu is up';
  pmatchesSelector.pressEnter(composer);
  composer.primaryButton.click(); // the module's own guard, independent of the disabled attribute
  assert.equal(S.submittedPrompts.length, 0, 'neither Enter nor Send submits while blocked');
  assert.equal(composer.input.value, 'typed while the menu is up', 'the draft is kept');

  composer.querySelector('.conv-composer-open-term').click();
  assert.deepEqual(views, [['s-menu', 'terminal']], 'Open Term calls setSessionView(id, "terminal")');

  // Clearing the menu re-enables Send and hides the notice on the next sync.
  state.sessions.get('s-menu')._waitingForInput = false;
  S.convComposer.sync('s-menu');
  assert.equal(notice.hidden, true);
  assert.equal(composer.primaryButton.disabled, false);
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1, 'after the menu clears Enter sends');
});

test('sync gates on SessionPhase.isBlockingWaitingReason and never throws on an unclassifiable running signal', () => {
  const { container } = pmatchesSelector.setup();
  global.SessionPhase = S.SessionPhase;
  const composer = S.convComposer.ensure('s-gate', container(), {});

  state.sessions.set('s-gate', { _waitingForInput: true, _waitingReason: 'choice' });
  S.convComposer.sync('s-gate');
  assert.equal(composer.primaryButton.disabled, true, 'choice is blocking');

  state.sessions.set('s-gate', { _waitingForInput: true, _waitingReason: 'idle: waiting for the model' });
  S.convComposer.sync('s-gate');
  assert.equal(composer.primaryButton.disabled, false, 'a non-blocking reason leaves Send enabled');

  state.sessions.set('s-gate', { _waitingForInput: true, _waitingReason: 'needs permission to run' });
  S.convComposer.sync('s-gate');
  assert.equal(composer.primaryButton.disabled, true, 'the permission substring is blocking');

  // A running predicate that cannot classify the session is simply not running, never a throw.
  state.sessions.set('s-gate', {});
  global._conversationSessionIsRunning = () => { throw new Error('boom'); };
  assert.doesNotThrow(() => S.convComposer.sync('s-gate'));
  assert.equal(composer.primaryButton.dataset.sendMode, 'send');
  assert.equal(composer.primaryButton.disabled, false);
});

test('at the outbox cap Send refuses with one line and keeps the text (nothing silently dropped)', async () => {
  const { container } = pmatchesSelector.setup();
  const cap = S.PromptOutboxFactory.DEFAULTS.maxEntriesPerSession;
  for (let i = 0; i < cap; i += 1) {
    window.CTMPromptOutbox.append('s-cap', 'row ' + i, [], { clientMessageId: 'cap-' + i });
  }
  window.submitPrompt = () => new Promise(() => {}); // nothing drains while the cap is under test
  const composer = S.convComposer.ensure('s-cap', container(), {});
  composer.input.value = 'over the cap';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const outcome = composer.querySelector('.conv-composer-outcome');
  assert.equal(outcome.hidden, false, 'one line explains the refusal');
  assert.equal(outcome.textContent,
    'Too many prompts are already queued for this session. Nothing was sent — your text is kept.');
  assert.equal(composer.input.value, 'over the cap', 'the text is kept');
  assert.equal(window.CTMPromptOutbox.list('s-cap').length, cap, 'no row was silently dropped or added');
  assert.equal(S.submittedPrompts.length, 0, 'nothing was handed to the transport');
});

test('when the browser cannot store the row, the text stays in the input and one line says so', async () => {
  const throwing = {
    getItem: () => null,
    setItem: () => { throw new Error('quota exceeded'); },
    removeItem: () => {},
  };
  const { container } = pmatchesSelector.setup({ storage: throwing });
  const composer = S.convComposer.ensure('s-nostore', container(), {});
  composer.input.value = 'keep me safe';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const outcome = composer.querySelector('.conv-composer-outcome');
  assert.equal(outcome.hidden, false);
  assert.equal(outcome.textContent, 'This browser cannot queue the prompt. Nothing was sent — your text is kept.');
  assert.equal(composer.input.value, 'keep me safe', 'the text is never cleared without a durable row');
  assert.equal(S.submittedPrompts.length, 0, 'no transport call without a durable row');
});

test('the draft is restored from localStorage when the composer is re-created and removed after an accepted send', async () => {
  const { container } = pmatchesSelector.setup();
  const store = new Map([['ctm.convComposerDraft.s-recreate', 'unchanged draft']]);
  global.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  const first = S.convComposer.ensure('s-recreate', container(), {});
  assert.equal(first.input.value, 'unchanged draft', 'seeded from the stored draft');
  const second = S.convComposer.ensure('s-recreate', container(), {}); // a fresh container ⇒ a re-created node
  assert.notEqual(second, first, 'the re-create mounted a new node');
  assert.equal(second.input.value, 'unchanged draft', 'the re-created composer restores the same draft');
  second.input.value = 'send me';
  pmatchesSelector.pressEnter(second);
  await pmatchesSelector.settle();
  assert.equal(store.has('ctm.convComposerDraft.s-recreate'), false, 'an accepted send removes the draft');
});

// ============================================================================
// layout wiring and keys/focus.
// ============================================================================

test('the composer is flex-shrink:0, its textarea caps at 40vh, and a ResizeObserver re-sticks the history only while following', () => {
  const css = S.readFileSync(path.join(S.ROOT, 'public/css/app.css'), 'utf8');
  assert.match(css, /\.term-container > \.conv-composer \{[^}]*flex-shrink:0/, 'the composer never shrinks');
  assert.match(css, /\.conv-composer \.agent-ui-composer-input \{[^}]*max-height:40vh/, 'the textarea caps at 40vh');
  assert.match(css, /\.conv-composer \.agent-ui-composer-actions \{[^}]*flex-wrap:wrap/, 'the actions row wraps');
  assert.match(css, /@media \(max-width: 768px\)/, 'a narrow-screen rule exists');

  // The wiring moved out of stream-view.js's one-liner into conv-composer.js's mountForSession.
  const source = S.readFileSync(path.join(S.ROOT, 'public/js/terminal/conv-composer.js'), 'utf8');
  assert.match(source, /convView\.style\.flex = '1 1 auto'/, 'the history takes the remaining space');
  assert.match(source, /convView\.style\.height = 'auto'/, 'the inline height:100% is replaced');
  assert.match(source, /new ResizeObserver\(\(\) => \{[\s\S]*?_conversationScrollNearBottom\(convView\)[\s\S]*?convView\.scrollTop = convView\.scrollHeight/,
    'growth re-applies stick-to-bottom only while following');
});

test('Enter and Cmd/Ctrl+Enter send; Shift+Enter and IME composition never do', async () => {
  const { container } = pmatchesSelector.setup();
  const composer = S.convComposer.ensure('s-keys', container(), {});

  composer.input.value = 'plain';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1, 'Enter sends');

  composer.input.value = 'meta';
  assert.equal(pmatchesSelector.pressKey(composer, { key: 'Enter', metaKey: true, shiftKey: false }), 1);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 2, 'Cmd+Enter sends');

  composer.input.value = 'ctrl';
  assert.equal(pmatchesSelector.pressKey(composer, { key: 'Enter', ctrlKey: true, shiftKey: false }), 1);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 3, 'Ctrl+Enter sends');

  composer.input.value = 'shift';
  assert.equal(pmatchesSelector.pressKey(composer, { key: 'Enter', shiftKey: true }), 0, 'Shift+Enter is not prevented → a newline is inserted');
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 3, 'Shift+Enter never sends');

  composer.input.value = 'ime';
  assert.equal(pmatchesSelector.pressKey(composer, { key: 'Enter', isComposing: true }), 0);
  assert.equal(pmatchesSelector.pressKey(composer, { key: 'Enter', keyCode: 229 }), 0, 'the Safari confirming keydown is ignored');
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 3, 'IME composition never sends');
});

test('keys typed in the composer reach no PTY frame; Escape interrupts only while the turn is running', () => {
  const { container } = pmatchesSelector.setup();
  const frames = [];
  global.send = (frame) => { frames.push(frame); };
  const composer = S.convComposer.ensure('s-escape', container(), {});

  pmatchesSelector.pressKey(composer, { key: '1' });
  pmatchesSelector.pressKey(composer, { key: 'a' });
  assert.deepEqual(frames, [], 'a typed character issues no client frame and never reaches the PTY');
  assert.equal(S.submittedPrompts.length, 0);

  pmatchesSelector.pressKey(composer, { key: 'Escape' });
  assert.deepEqual(frames, [], 'Escape on an idle turn is a no-op');

  composer.setRunningState(true, 'queue', false);
  pmatchesSelector.pressKey(composer, { key: 'Escape' });
  assert.deepEqual(frames, [{ type: 'interrupt-session', id: 's-escape' }], 'Escape while running interrupts exactly once');
});

test('focus moves only on a focus:true switch and never away from an editable element the owner is in', () => {
  const { container } = pmatchesSelector.setup();
  const composer = S.convComposer.ensure('s-focus', container(), {});
  S.convComposer.setVisible('s-focus', true);
  assert.equal(composer.input.focused, false, 'a plain show never moves focus');
  S.convComposer.setVisible('s-focus', true, { focus: true });
  assert.equal(composer.input.focused, true, 'a focus:true switch moves focus');

  composer.input.focused = false;
  const editable = { tagName: 'INPUT' };
  global.isUserEditableFocusElement = (el) => el === editable;
  global.document.activeElement = editable;
  S.convComposer.setVisible('s-focus', true, { focus: true });
  assert.equal(composer.input.focused, false, 'never steals focus from an editable element');
  global.document.activeElement = null;
  S.convComposer.setVisible('s-focus', true, { focus: true });
  assert.equal(composer.input.focused, true);
});

// ============================================================================
// The submit path.
// ============================================================================
test('a send writes ONE durable row first, then one window.submitPrompt call with the row id', async () => {
  const { container } = pmatchesSelector.setup();
  const composer = S.convComposer.ensure('s-send', container(), {});
  composer.input.value = '  hello there  ';
  pmatchesSelector.pressEnter(composer);
  // The row is durable BEFORE any transport — visible synchronously, without awaiting the drain.
  const row = pmatchesSelector.outboxRows('s-send')[0];
  assert.ok(row, 'the prompt is in the outbox before the transport');
  assert.equal(row.text, 'hello there', 'the wire text is trimmed');
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1, 'one press → one submitPrompt call');
  const call = S.submittedPrompts[0];
  assert.equal(call.id, 's-send');
  assert.equal(call.text, 'hello there', 'the wire text is trimmed (unchanged from conv-only)');
  assert.equal(call.options.source, 'web');
  assert.deepEqual(call.options.attachments, []);
  assert.match(call.options.clientMessageId,
    /^conv_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    'conv_ + crypto.randomUUID()');
  assert.equal(call.options.clientMessageId, row.clientMessageId, 'the row id is the transport id');
  assert.equal(composer.input.value, '', 'an accepted send leaves the input empty');
});

test('a press while a submit is pending is ignored — keydown AND the primary button, one row', async () => {
  const { container } = pmatchesSelector.setup();
  let release = () => {};
  const pending = new Promise((resolve) => { release = resolve; });
  window.submitPrompt = (id, text, options) => { S.submittedPrompts.push({ id, text, options }); return pending; };
  const composer = S.convComposer.ensure('s-lock', container(), {});
  composer.input.value = 'first';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1);
  assert.equal(composer.primaryButton.disabled, true, 'the primary button is disabled while pending');

  composer.input.value = 'second';
  pmatchesSelector.pressEnter(composer);
  composer.primaryButton.click();
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1, 'both presses while pending are ignored');
  assert.equal(pmatchesSelector.outboxRows('s-lock').length, 1, 'and no second row was queued');
  assert.equal(composer.input.value, 'second', 'the ignored press did not touch the input');

  release({ ok: true, status: 'sent' });
  await pmatchesSelector.settle();
  assert.equal(composer.primaryButton.disabled, false, 'pending clears when the submit settles');
  composer.input.value = 'third';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 2, 'after the lock clears a new press goes through');
  assert.notEqual(S.submittedPrompts[1].options.clientMessageId, S.submittedPrompts[0].options.clientMessageId,
    'one id per press, never reused');
});

test('a retryable refusal queues the row as waiting; a non-retryable refusal fails it and gives the text back', async () => {
  const { container } = pmatchesSelector.setup();
  // A retryable refusal (WAITING_REASONS) keeps the row: "kept, will send when the turn ends".
  window.submitPrompt = () => Promise.resolve({ ok: false, status: 'needs_attention', reason: 'session_busy' });
  const waitingComposer = S.convComposer.ensure('s-waiting', container(), {});
  waitingComposer.input.value = 'please retry me';
  pmatchesSelector.pressEnter(waitingComposer);
  await pmatchesSelector.settle();
  const waiting = pmatchesSelector.outboxRows('s-waiting')[0];
  assert.equal(waiting.state, 'waiting', 'session_busy is "kept, will send when the turn ends"');
  assert.equal(waiting.waitReason, 'session_busy');
  assert.equal(waitingComposer.input.value, '', 'the prompt is durably held, so the input is empty');
  assert.equal(waitingComposer.primaryButton.disabled, false);

  // A non-retryable refusal is the ONE impossible send: the row fails, its text comes back, one line
  // says why, and the row is retired so the text is not doubled.
  window.submitPrompt = () => Promise.resolve({ status: 'failed', error: 'read_only_mirror' });
  const failedComposer = S.convComposer.ensure('s-failed', container(), {});
  failedComposer.input.value = 'give me back';
  pmatchesSelector.pressEnter(failedComposer);
  await pmatchesSelector.settle();
  assert.equal(failedComposer.input.value, 'give me back', 'a non-retryable failure gives the text back');
  assert.equal(pmatchesSelector.outboxRows('s-failed').length, 0, 'the failed row is retired after the restore');
  const outcome = failedComposer.querySelector('.conv-composer-outcome');
  assert.equal(outcome.hidden, false, 'one line says why');
  assert.equal(outcome.textContent, 'Not sent — read_only_mirror.');
});

test('a private-state lease refusal is a WAITING reason — the row is kept and no red line appears', async () => {
  const { container } = pmatchesSelector.setup();
  // The real, cut-connection refusal: `window.submitPrompt` (the private-state runtime wrapper) checks
  // the live lease BEFORE any transport, so a dropped connection answers with this — never with
  // transport_unavailable. With the socket cut: rows: 0 + the red line
  // "Not sent — private_state_paused." — the row must be KEPT instead.
  window.submitPrompt = () => Promise.resolve({ ok: false, status: 'needs_attention', reason: 'private_state_paused' });
  const composer = S.convComposer.ensure('s-paused', container(), {});
  composer.input.value = 'survives the cut';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const rows = pmatchesSelector.outboxRows('s-paused');
  assert.equal(rows.length, 1, 'the cut-connection prompt is queued, not refused');
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].waitReason, 'private_state_paused');
  assert.equal(rows[0].text, 'survives the cut');
  assert.equal(composer.input.value, '', 'the durable row owns the prompt');
  // The rows host is a SIBLING of the composer (inserted before it in the same container), which is
  // also where the page renders them — read them there, not inside the composer.
  const rowEls = composer.parentNode.querySelectorAll('.conv-outbox-row');
  assert.equal(rowEls.length, 1, 'the queued row is rendered above the composer');
  assert.equal(rowEls[0].querySelectorAll('.conv-outbox-row-reason').length, 1, 'the row carries the one reason line');
  assert.equal(rowEls[0].querySelector('.conv-outbox-row-reason').textContent, 'Will send when the connection is back.');
  const outcome = composer.querySelector('.conv-composer-outcome');
  assert.ok(!outcome || outcome.hidden === true || outcome.textContent === '',
    'a waiting row never also writes the red outcome line');
});

test('a throw from submitPrompt keeps the row durable and releases the lock', async () => {
  const { container } = pmatchesSelector.setup();
  window.submitPrompt = () => { throw new Error('ws closed'); };
  const composer = S.convComposer.ensure('s-throw', container(), {});
  composer.input.value = 'survives a throw';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const row = pmatchesSelector.outboxRows('s-throw')[0];
  assert.ok(row, 'the throw never loses the prompt — it is already durably queued');
  assert.equal(row.state, 'waiting', 'a transport throw is "not sent yet", never terminal');
  assert.equal(row.text, 'survives a throw');
  assert.equal(composer.primaryButton.disabled, false, 'pending is cleared in finally');
  assert.equal(composer.primaryButton.dataset.sendMode, 'send');
});

test('the draft store is per session and an accepted send removes only this session\'s key', async (t) => {
  const { container } = pmatchesSelector.setup();
  // The debounce is the thing under test, so the clock is injected and ticked — never slept through
  // (tools/test-timing-lint.js TM-1).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Map([['ctm.convComposerDraft.s-draft', 'half-written'], ['ctm.convComposerDraft.s-other', 'keep me']]);
  global.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  const composer = S.convComposer.ensure('s-draft', container(), {});
  assert.equal(composer.input.value, 'half-written', 'seeded through createComposer({ draft })');
  composer.input.value = 'half-written more';
  composer.input._listeners.input[0]();
  assert.equal(store.get('ctm.convComposerDraft.s-draft'), 'half-written', 'the write is debounced, not immediate');
  t.mock.timers.tick(300);
  assert.equal(store.get('ctm.convComposerDraft.s-draft'), 'half-written more', 'the draft is persisted after the debounce');
  composer.input.value = 'send it';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(store.has('ctm.convComposerDraft.s-draft'), false, 'an accepted send removes the draft');
  assert.equal(store.get('ctm.convComposerDraft.s-other'), 'keep me', 'another session\'s draft is untouched');
});

test('an image rides the prompt as an attachment and leads the wire text; a busy session queues it with the row', async () => {
  const { container } = pmatchesSelector.setup();
  S.capsById.set('s-img', { input: { attachments: true } });
  const { uploads, posts } = pmatchesSelector.stubUploader();
  window.submitPrompt = (id, text, options) => {
    S.submittedPrompts.push({ id, text, options });
    return Promise.resolve({ ok: false, status: 'needs_attention', reason: 'session_busy' });
  };
  const composer = S.convComposer.ensure('s-img', container(), {});
  assert.equal(pmatchesSelector.attachButton(composer).hidden, false, 'the session advertises image attachments');
  composer.fileInput.files = [{ name: 'shot.png', type: 'image/png' }];
  composer.fileInput._listeners.change[0]();
  await pmatchesSelector.settle();
  assert.equal(uploads.length, 1, 'the file went through the shared uploader');
  assert.match(uploads[0].url, /^\/api\/images\/upload\?prompt_id=0&defer_row=1&source=terminal-path&filename=/);
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images (1 attached)');

  // Type AFTER the attach: the token is already in the text, so the text goes on at the caret.
  pmatchesSelector.setCaret(composer, composer.input.value.length);
  composer.input.value += 'look at this';
  pmatchesSelector.inputEvent(composer, 'insertText');
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1);
  assert.equal(S.submittedPrompts[0].text, '[Image #1] look at this',
    'the label leads the wire text — lib/session-image-refs.js joins the manifest on that token');
  assert.equal(S.submittedPrompts[0].options.attachments.length, 1);
  assert.equal(S.submittedPrompts[0].options.attachments[0].filename, 'conv-image-1.png');
  assert.equal(posts.length, 0, 'a refused prompt records no manifest');
  // The row owns the images — the shelf
  // clears at append, not at acceptance; the busy session keeps the prompt queued with its image.
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images', 'the shelf clears at append');
  const rows = pmatchesSelector.outboxRows('s-img');
  assert.equal(rows.length, 1, 'the busy session keeps the prompt queued, not refused');
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].waitReason, 'session_busy');
  assert.equal(rows[0].text, '[Image #1] look at this', 'the label and text ride the durable row');
  assert.equal(rows[0].attachments[0].path, '/data/images/conv-image-1.png');
  assert.equal(rows[0].attachments[0].origin, undefined, 'a local ref carries no origin');
  assert.equal(composer.input.value, '', 'the row owns the prompt');
});

test('an accepted image prompt posts ONE manifest and clears the shelf', async () => {
  const { container } = pmatchesSelector.setup();
  S.capsById.set('s-img-ok', { input: { attachments: true } });
  const { posts } = pmatchesSelector.stubUploader();
  const composer = S.convComposer.ensure('s-img-ok', container(), {});
  composer.fileInput.files = [{ name: 'shot.png', type: 'image/png' }];
  composer.fileInput._listeners.change[0]();
  await pmatchesSelector.settle();
  pmatchesSelector.setCaret(composer, composer.input.value.length);
  composer.input.value += 'ship it';
  pmatchesSelector.inputEvent(composer, 'insertText');
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1);
  assert.equal(S.submittedPrompts[0].text, '[Image #1] ship it');
  assert.equal(posts.length, 1, 'exactly one manifest write per accepted image prompt');
  assert.match(posts[0].url, /^\/api\/sessions\/s-img-ok\/image-refs\?token=test-token$/);
  const body = JSON.parse(posts[0].init.body);
  assert.equal(body.sessionId, 's-img-ok');
  assert.equal(body.promptText, '[Image #1] ship it');
  assert.equal(body.images.length, 1);
  assert.equal(body.images[0].filename, 'conv-image-1.png');
  assert.equal(body.images[0].label, '[Image #1]');
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images', 'the shelf is cleared after an accepted send');

  composer.input.value = 'no image this time';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.deepEqual(S.submittedPrompts[1].options.attachments, [], 'the next prompt carries no attachments');
});

test('a remote session queues the image row with viewer refs (the copy is the drain\'s job)', async () => {
  const { container } = pmatchesSelector.setup();
  S.capsById.set('s-remote', { input: { attachments: true } });
  pmatchesSelector.stubUploader();
  window._ctmSessionOwnedElsewhere = () => true;
  delete window.SessionImageMaterialize; // not loaded → the drain reports transport_unavailable
  const composer = S.convComposer.ensure('s-remote', container(), {});
  composer.fileInput.files = [{ name: 'shot.png', type: 'image/png' }];
  composer.fileInput._listeners.change[0]();
  await pmatchesSelector.settle();
  pmatchesSelector.setCaret(composer, composer.input.value.length);
  composer.input.value += 'to the other machine';
  pmatchesSelector.inputEvent(composer, 'insertText');
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 0, 'viewer paths are never handed to a remote session');
  assert.equal(S.toasts.length, 0, 'a missing copy module is never a Send-time "Image not sent" toast');
  assert.equal(composer.input.value, '', 'the durable row owns the prompt');
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images', 'the shelf clears at append');
  const rows = pmatchesSelector.outboxRows('s-remote');
  assert.equal(rows.length, 1, 'the prompt is queued, never refused');
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].waitReason, 'transport_unavailable');
  assert.equal(rows[0].text, '[Image #1] to the other machine');
  assert.equal(rows[0].attachments[0].origin, 'viewer', 'the ref is marked so the drain copies it');
  assert.equal(rows[0].attachments[0].path, '/data/images/conv-image-1.png');
});

test('with the menu notice shown, an attach updates the Attach button, never Open Term', async () => {
  const { container } = pmatchesSelector.setup();
  global.SessionPhase = S.SessionPhase;
  S.capsById.set('s-notice', { input: { attachments: true } });
  pmatchesSelector.stubUploader();
  state.sessions.set('s-notice', { _waitingForInput: true, _waitingReason: 'approval', meta: { label: 'Claude' } });
  const composer = S.convComposer.ensure('s-notice', container(), {});
  S.convComposer.sync('s-notice');
  const openTerm = composer.querySelector('.conv-composer-open-term');
  assert.ok(openTerm, 'the wait notice and its Open Term button are present');
  const openTermTitle = openTerm.title;

  pmatchesSelector.pasteInto(composer, pmatchesSelector.imagePaste([{ name: 'shot.png', type: 'image/png' }]));
  await pmatchesSelector.settle();
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images (1 attached)');
  assert.equal(pmatchesSelector.attachButton(composer).textContent, 'Attach (1)', 'the count is visible without a tooltip (touch)');
  assert.equal(openTerm.title, openTermTitle, 'Open Term keeps its own title');
  assert.equal(openTerm.textContent, 'Open Term');
});

// ============================================================================
// Image paste: a paste into the composer rides the SAME onFiles path the Attach button uses.
// ============================================================================
test('an image pasted into the composer attaches through onFiles; a text paste is left alone', async () => {
  const { container } = pmatchesSelector.setup();
  S.capsById.set('s-paste', { input: { attachments: true } });
  const { uploads } = pmatchesSelector.stubUploader();
  const composer = S.convComposer.ensure('s-paste', container(), {});
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images', 'nothing attached yet');

  const prevented = pmatchesSelector.pasteInto(composer, pmatchesSelector.imagePaste([{ name: 'shot.png', type: 'image/png' }]));
  await pmatchesSelector.settle();
  assert.equal(prevented, 1, 'an image paste is intercepted so the browser does not also insert a filename');
  assert.equal(uploads.length, 1, 'the pasted image went through the composer onFiles path');
  assert.equal(pmatchesSelector.attachButton(composer).title, 'Attach images (1 attached)', 'the shelf/attach title updates');

  // A text paste carries no image file: never intercepted, no upload, and the default paste still applies.
  const textPrevented = pmatchesSelector.pasteInto(composer, { items: [{ kind: 'string', type: 'text/plain' }], files: [] });
  assert.equal(textPrevented, 0, 'a text paste is never intercepted');
  assert.equal(uploads.length, 1, 'no upload for a text paste');
  assert.equal(S.submittedPrompts.length, 0, 'a paste never submits');
});

test('the paste handler falls back to clipboardData.files when items expose no getAsFile', async () => {
  const { container } = pmatchesSelector.setup();
  S.capsById.set('s-paste-fallback', { input: { attachments: true } });
  const { uploads } = pmatchesSelector.stubUploader();
  const composer = S.convComposer.ensure('s-paste-fallback', container(), {});
  const prevented = pmatchesSelector.pasteInto(composer, { items: [], files: [{ name: 'shot.png', type: 'image/png' }] });
  await pmatchesSelector.settle();
  assert.equal(prevented, 1);
  assert.equal(uploads.length, 1, 'the files fallback attaches too');
});

test('a composer built without onFiles binds no paste handler (nothing to attach)', () => {
  const { container } = pmatchesSelector.setup();
  const bare = S.AgentUIPrimitives.createComposer({ document: S.documentShim });
  container().appendChild(bare);
  assert.equal((bare.input._listeners.paste || []).length, 0, 'no onFiles ⇒ no paste listener');
  assert.equal(typeof pmatchesSelector.pasteHandler(S.convComposer.ensure('s-paste-bare', container(), {})), 'function',
    'a composer with onFiles (the module always passes one) does bind it');
});

test('paste failure paths — no clipboardData, a null getAsFile, and a capability-disabled session', async () => {
  const { container } = pmatchesSelector.setup();
  S.capsById.set('s-paste-caps', { input: { attachments: false } }); // dsh-like: attach is not advertised
  const { uploads } = pmatchesSelector.stubUploader();
  const composer = S.convComposer.ensure('s-paste-caps', container(), {});

  // No clipboardData at all: not intercepted, and the handler never throws.
  assert.equal(pmatchesSelector.pasteInto(composer, undefined), 0, 'a paste with no clipboardData is left to the browser');
  // An item that is a "file" but whose getAsFile() yields nothing is not an image file.
  assert.equal(pmatchesSelector.pasteInto(composer, { items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }], files: [] }), 0,
    'a null getAsFile is not an attached file');
  // An image paste on a session that does not advertise attachments is intercepted, but onFiles attaches
  // nothing and the disabled title is kept.
  assert.equal(pmatchesSelector.pasteInto(composer, pmatchesSelector.imagePaste([{ name: 'shot.png', type: 'image/png' }])), 1);
  await pmatchesSelector.settle();
  assert.equal(uploads.length, 0, 'no upload for a session that does not advertise image attachments');
  assert.equal(pmatchesSelector.attachButton(composer).title,
    'Images are unavailable: this DeepSeek Harness agent did not advertise image prompt support.');
});

test('the index.html terminal paste handler yields to a target inside a composer', () => {
  const source = S.readFileSync(path.join(S.ROOT, 'public/index.html'), 'utf8');
  // The capture-phase terminal handler returns early for a target inside any composer, before its own
  // TTL guard, so the composer textarea's own paste handler receives the event untouched.
  assert.match(source,
    /addEventListener\('paste', async \(e\) => \{\n\s*if \(e\.target && e\.target\.closest && e\.target\.closest\('\.conv-composer, \.conv-only-composer, \.agent-ui-composer'\)\) return;/,
    'the terminal paste handler ignores pastes aimed inside a composer');
});

// ============================================================================
// The conv-only call site's options.
// ============================================================================
test('the conv-only call site keeps its className, drafts are ON, and a running dsh turn queues as waiting', async () => {
  const { container } = pmatchesSelector.setup();
  const reads = [];
  const writes = [];
  global.localStorage = {
    getItem: (key) => { reads.push(key); return null; },
    setItem: (key) => { writes.push(key); },
    removeItem: (key) => { writes.push(key); },
  };
  S.capsById.set('s-convonly', { input: { queue: false, attachments: false } });
  const composer = S.convComposer.ensure('s-convonly', container(), {
    className: 'conv-only-composer', respectQueueCap: true, persistDraft: true,
  });
  assert.equal(composer.className, 'agent-ui-composer conv-only-composer');
  assert.deepEqual(reads, ['ctm.convComposerDraft.s-convonly'], 'persistDraft:true seeds from the draft store');
  assert.equal(pmatchesSelector.attachButton(composer).hidden, true, 'the dsh row does not advertise attachments');
  assert.equal(pmatchesSelector.attachButton(composer).title,
    'Images are unavailable: this DeepSeek Harness agent did not advertise image prompt support.');

  // No queue capability + a running turn is queued as `waiting`, never silently dropped.
  composer.setRunningState(true, 'queue', false);
  composer.input.value = 'while running';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 0, 'input.queue false → the prompt waits for the turn to end');
  const rows = pmatchesSelector.outboxRows('s-convonly');
  assert.equal(rows.length, 1, 'the prompt is durably queued');
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].waitReason, 'session_busy');
  assert.equal(composer.input.value, '', 'the durable row owns the prompt');

  // The turn ends: the waiting row is delivered with its own id.
  composer.setRunningState(false, 'queue', false);
  composer.input.value = 'now';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 1, 'the waiting row is delivered when the turn ends');
  assert.equal(S.submittedPrompts[0].text, 'while running');
  assert.equal(S.submittedPrompts[0].options.clientMessageId, rows[0].clientMessageId, 'the row id is the transport id');
  assert.equal(composer.primaryButton.disabled, false);

  // Idempotent on the conv-only className too: the tab re-enters this path on every rebuild.
  const host = container();
  const first = S.convComposer.ensure('s-convonly-2', host, { className: 'conv-only-composer', respectQueueCap: true, persistDraft: true });
  assert.equal(S.convComposer.ensure('s-convonly-2', host, { className: 'conv-only-composer', respectQueueCap: true, persistDraft: true }), first);
  assert.equal(host.children.length, 1);
});

test('conv-only-session.js keeps its mount condition, calls the shared module, and no longer owns the code', () => {
  const source = S.readFileSync(path.join(S.ROOT, 'public/js/terminal/conv-only-session.js'), 'utf8');
  assert.match(source, /CTMConvComposer\.ensure\(id, container, \{ className: 'conv-only-composer', respectQueueCap: true, persistDraft: true \}\)/, 'the call site names the shared module and persistDraft:true');
  assert.match(source, /function _sessionCliUnavailable\(/, 'the mount condition stays');
  assert.match(source, /_convOnlyHandleSubmitStatus/, 'the terminal-status reset stays');
  for (const moved of ['_convOnlySubmit', '_convOnlyAttachImages', '_convOnlyUploadImage', 'function _ensureConvOnlyComposer', 'function _convOnlyWireText']) {
    assert.equal(source.includes(moved), false, `the moved symbol ${moved} is gone from conv-only-session.js`);
  }
  const module = S.readFileSync(path.join(S.ROOT, 'public/js/terminal/conv-composer.js'), 'utf8');
  for (const symbol of ['_convOnlySubmit', '_convOnlyAttachImages', '_convOnlyUploadImage', '_convOnlyAfterSubmit', '_convOnlyUpdateAttachTitle', '_convOnlyRecordImageRefs']) {
    assert.ok(module.includes('function ' + symbol) || module.includes('async function ' + symbol), `${symbol} lives in conv-composer.js`);
  }
});

// ============================================================================
// The outbox-first path and its visible rows
// ============================================================================

test('classifySubmitOutcome is total over the server\'s relay + preflight vocabulary', () => {
  const classify = S.convComposer.classifySubmitOutcome;
  const relay = require('../../../lib/relay-submit-outcome.js').RELAY_SUBMIT_REASONS;
  for (const reason of relay) {
    assert.deepEqual(classify({ ok: false, status: 'needs_attention', reason }),
      { kind: 'waiting', reason }, `relay reason ${reason} keeps the row waiting`);
  }
  // lib/root-prompt-flow.js PREFLIGHT_RETRYABLE: every member must keep waiting (read from source, so
  // a new server reason without a row fails HERE instead of silently shipping).
  const flowSource = S.readFileSync(path.join(S.ROOT, 'lib/root-prompt-flow.js'), 'utf8');
  const block = flowSource.match(/const PREFLIGHT_RETRYABLE = new Set\(\[([\s\S]*?)\]\);/)[1];
  // Comment text carries apostrophes ("session's"), so drop the `//` tails before reading the literals.
  const members = [...block.replace(/\/\/[^\n]*/g, '').matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
  assert.ok(members.length >= 5, 'the preflight set was parsed');
  assert.ok(members.includes('lead_model_switching') && members.includes('provider_not_ready'),
    'the parse read the set members, not comment words');
  for (const reason of members) {
    assert.equal(classify({ reason }).kind, 'waiting', `PREFLIGHT_RETRYABLE member ${reason} keeps waiting`);
  }
  for (const reason of ['transport_unavailable', 'machine_unreachable', 'machine_restarting', 'restore_deferred']) {
    assert.equal(classify({ ok: false, status: 'needs_attention', reason }).kind, 'waiting', reason);
  }
  // A durable acceptance is the ONLY ack.
  assert.deepEqual(classify({ status: 'sent', signal: 'durable_row' }), { kind: 'ack', reason: '' });
  assert.deepEqual(classify({ ok: true, status: 'sent' }), { kind: 'ack', reason: '' });
  // needs_attention is NEVER read as accepted (the old refusedRecord did exactly that).
  assert.equal(classify({ ok: false, status: 'needs_attention', reason: 'read_only_mirror' }).kind, 'failed');
  // session_not_live is impossible UNLESS the session will be revived.
  assert.equal(classify({ status: 'failed', reason: 'session_not_live' }).kind, 'failed');
  assert.equal(classify({ status: 'failed', reason: 'session_not_live', restore_deferred: true }).kind, 'waiting');
  assert.equal(classify({ status: 'failed', reason: 'session_not_live', activate_required: true }).kind, 'waiting');
  // A server-side retryable flag overrides an unknown code; a non-object never throws.
  assert.equal(classify({ ok: false, status: 'needs_attention', retryable: true, reason: 'something_new' }).kind, 'waiting');
  assert.equal(classify(null).kind, 'failed');
});

test('with the socket down Send leaves one waiting row (input empty, draft cleared); the reconnect sends it once and the echo retires it', async () => {
  const { container } = pmatchesSelector.setup();
  global.localStorage.setItem('ctm.convComposerDraft.s-offline', 'while the socket is down');
  const calls = [];
  window.submitPrompt = (id, text, options) => {
    calls.push({ id, text, options });
    // The socket is down: the hub answers a retryable relay refusal.
    return Promise.resolve(calls.length === 1
      ? { ok: false, status: 'needs_attention', reason: 'relay_no_link' }
      : { ok: true, status: 'sent', signal: 'durable_row' });
  };
  const composer = S.convComposer.ensure('s-offline', container(), {});
  assert.equal(composer.input.value, 'while the socket is down', 'the draft is seeded');
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(calls.length, 1, 'the first attempt goes out immediately');
  const row = pmatchesSelector.outboxRows('s-offline')[0];
  assert.equal(row.state, 'waiting', 'the row is kept, never lost');
  assert.equal(row.waitReason, 'relay_no_link');
  assert.equal(row.text, 'while the socket is down');
  assert.equal(composer.input.value, '', 'the durable row owns the prompt');
  assert.equal(global.localStorage.getItem('ctm.convComposerDraft.s-offline'), null, 'the draft is cleared once the row is durable');

  // The socket reopens: the generic drain re-sends the SAME row id, and the durable echo retires it.
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await pmatchesSelector.settle();
  assert.equal(calls.length, 2, 'the reconnect drains the waiting row');
  assert.equal(calls[1].options.clientMessageId, row.clientMessageId, 'the same id, so the server dedupes');
  assert.equal(calls[1].text, 'while the socket is down');
  assert.equal(window.CTMPromptOutbox.ack('s-offline', row.clientMessageId, { status: 'sent', signal: 'durable_row' }), true);
  assert.equal(pmatchesSelector.outboxRows('s-offline')[0].state, 'acked-pending-echo', 'the durable echo retires the row from the pending set');
  assert.equal(window.CTMPromptOutbox.listPending('s-offline').length, 0, 'nothing is left to drain');
  assert.equal(composer.parentNode.querySelectorAll('.conv-outbox-row').length, 0, 'no duplicate row survives');
});

test('a relay_no_link row survives past autoRetryWindowMs and is delivered when the relay answers again', async () => {
  let fakeNow = 1;
  const { container } = pmatchesSelector.setup({ outbox: { now: () => fakeNow } });
  const calls = [];
  window.submitPrompt = (id, text, options) => {
    calls.push({ id, text, options });
    return Promise.resolve(calls.length === 1
      ? { ok: false, status: 'needs_attention', reason: 'relay_no_link' }
      : { ok: true, status: 'sent', signal: 'durable_row' });
  };
  const composer = S.convComposer.ensure('s-long-outage', container(), {});
  composer.input.value = 'ten minutes later';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(pmatchesSelector.outboxRows('s-long-outage')[0].state, 'waiting');
  fakeNow += 700000; // past autoRetryWindowMs (600 000) — the old design went 'unconfirmed' here
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await pmatchesSelector.settle();
  assert.equal(calls.length, 2, 'a waiting row is exempt from the retry window');
  assert.equal(pmatchesSelector.outboxRows('s-long-outage')[0].state, 'inflight', 'never parked as unconfirmed');
});

test('a page load re-drains a row a previous page left waiting; install() wires the signals once', async () => {
  pmatchesSelector.setup();
  window.CTMPromptOutbox.append('s-reload', 'left over', [], { clientMessageId: 'conv_reload_1' });
  window.CTMPromptOutbox.markWaiting('s-reload', 'conv_reload_1', 'transport_unavailable');
  const calls = [];
  window.submitPrompt = (id, text, options) => { calls.push({ id, text, options }); return Promise.resolve({ ok: true, status: 'sent' }); };
  const added = [];
  const realAdd = global.addEventListener;
  global.addEventListener = (type) => { added.push(type); };
  try {
    S.PromptOutboxDrain.install();
    S.PromptOutboxDrain.install(); // idempotent
  } finally {
    global.addEventListener = realAdd;
  }
  await pmatchesSelector.settle();
  assert.equal(calls.length, 1, 'the boot drain sent the left-over row');
  assert.equal(calls[0].options.clientMessageId, 'conv_reload_1');
  assert.deepEqual(added, ['online', 'pageshow', 'load'], 'the page-level signals are wired exactly once');
});

test('two prompts queued while down are delivered in order, one in flight at a time', async () => {
  pmatchesSelector.setup();
  const calls = [];
  window.submitPrompt = (id, text, options) => { calls.push({ id, text, options }); return Promise.resolve({ ok: true, status: 'sent' }); };
  window.CTMPromptOutbox.append('s-fifo', 'first', [], { clientMessageId: 'conv_fifo_1' });
  window.CTMPromptOutbox.append('s-fifo', 'second', [], { clientMessageId: 'conv_fifo_2' });
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await pmatchesSelector.settle();
  assert.equal(calls.length, 1, 'one row in flight per session');
  assert.equal(calls[0].text, 'first', 'FIFO');
  // The first is retired by its echo; the next drain takes the second.
  window.CTMPromptOutbox.ack('s-fifo', 'conv_fifo_1', { status: 'sent', signal: 'durable_row' });
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await pmatchesSelector.settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].text, 'second');
});

test('the generic drain never re-transports a Memda row (its own send controls stay in charge)', async () => {
  pmatchesSelector.setup();
  const calls = [];
  window.submitPrompt = (id, text, options) => { calls.push({ id, text, options }); return Promise.resolve({ ok: true, status: 'sent' }); };
  window._promptSubmissionSessionType = (id) => (id === 's-memda' ? 'memda' : 'cli');
  window.CTMPromptOutbox.append('s-memda', 'memda queued', [], { clientMessageId: 'conv_memda_1' });
  window.CTMPromptOutbox.markWaiting('s-memda', 'conv_memda_1', 'transport_unavailable');
  window.CTMPromptOutbox.append('s-cli', 'cli queued', [], { clientMessageId: 'conv_cli_1' });
  window.CTMPromptOutbox.markWaiting('s-cli', 'conv_cli_1', 'transport_unavailable');
  window.CTMPromptOutboxDrain.drainAll({ reset: true });
  await pmatchesSelector.settle();
  assert.deepEqual(calls.map((call) => call.id), ['s-cli'], 'only the non-Memda session is drained generically');
});

test('a waiting row renders at the bottom of the Conv transcript with badge "Queued" and its reason', async () => {
  const { container } = pmatchesSelector.setup();
  window.submitPrompt = () => Promise.resolve({ ok: false, status: 'needs_attention', reason: 'machine_unreachable' });
  const composer = S.convComposer.ensure('s-row', container(), {});
  composer.input.value = 'row please';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const host = composer.parentNode;
  const rows = host.querySelectorAll('.conv-outbox-row');
  assert.equal(rows.length, 1, 'one queued-prompt row');
  assert.equal(rows[0].dataset.state, 'waiting');
  assert.equal(rows[0].dataset.clientMessageId, pmatchesSelector.outboxRows('s-row')[0].clientMessageId);
  assert.equal(rows[0].querySelector('.conv-outbox-row-badge').textContent, 'Queued');
  assert.equal(rows[0].querySelector('.conv-outbox-row-text').textContent, 'row please');
  assert.equal(rows[0].querySelector('.conv-outbox-row-reason').textContent,
    "Will send when the session's machine is reachable.");
  assert.ok(host.children.indexOf(rows[0].parentNode) < host.children.indexOf(composer),
    'the rows sit above the composer at the bottom of the transcript');
  // 2: the row's own reason line is the ONE place. The composer outcome line is the error line and
  // must stay empty for a queued prompt — a second copy in red is the defect this pins.
  assert.equal(rows[0].querySelectorAll('.conv-outbox-row-reason').length, 1, 'exactly one reason line');
  // The outcome node is created lazily, so "absent" is the same verdict as "hidden/empty": nothing
  // painted the red error line for a queued prompt.
  const outcome = composer.querySelector('.conv-composer-outcome');
  assert.ok(!outcome || outcome.hidden === true || outcome.textContent === '',
    'a queued prompt does not also paint the red outcome line');
});

test('Cancel removes the row and puts the text back into an empty composer', async () => {
  const { container } = pmatchesSelector.setup();
  window.submitPrompt = () => Promise.resolve({ ok: false, status: 'needs_attention', reason: 'machine_unreachable' });
  const composer = S.convComposer.ensure('s-cancel', container(), {});
  composer.input.value = 'cancel me';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const cancel = composer.parentNode.querySelector('.conv-outbox-cancel');
  assert.ok(cancel, 'the row has a Cancel button');
  cancel.click();
  assert.equal(pmatchesSelector.outboxRows('s-cancel').length, 0, 'Cancel removes the row');
  assert.equal(composer.input.value, 'cancel me', 'the text comes back to the empty composer');
  assert.equal(composer.parentNode.querySelectorAll('.conv-outbox-row').length, 0);
});

test('Send now drains immediately with the same row id', async () => {
  const { container } = pmatchesSelector.setup();
  const calls = [];
  window.submitPrompt = (id, text, options) => {
    calls.push({ id, text, options });
    return Promise.resolve(calls.length === 1
      ? { ok: false, status: 'needs_attention', reason: 'relay_no_link' }
      : { ok: true, status: 'sent' });
  };
  const composer = S.convComposer.ensure('s-now', container(), {});
  composer.input.value = 'send me now';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(calls.length, 1);
  const row = pmatchesSelector.outboxRows('s-now')[0];
  composer.parentNode.querySelector('.conv-outbox-send-now').click();
  await pmatchesSelector.settle();
  assert.equal(calls.length, 2, 'Send now drains immediately');
  assert.equal(calls[1].options.clientMessageId, row.clientMessageId);
});

test('an ended session shows exactly one line and keeps the text in the composer', async () => {
  const { container } = pmatchesSelector.setup();
  window.submitPrompt = () => { throw new Error('an ended session is never submitted'); };
  // Client-known end: the `_exited` flag, and the same verdict on meta.
  state.sessions.set('s-ended', { meta: { liveStatus: 'exited' } });
  const composer = S.convComposer.ensure('s-ended', container(), {});
  composer.input.value = 'too late';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  assert.equal(S.submittedPrompts.length, 0, 'nothing was sent');
  const outcome = composer.querySelector('.conv-composer-outcome');
  assert.equal(outcome.hidden, false);
  assert.equal(outcome.textContent, 'This session has ended — nothing was sent.');
  assert.equal(composer.input.value, 'too late', 'the text stays in the composer');
  assert.equal(pmatchesSelector.outboxRows('s-ended').length, 0, 'no row is queued for a dead session');

  // Server-known end: session_not_live without restore_deferred is the same impossible send.
  window.submitPrompt = () => Promise.resolve({ status: 'failed', reason: 'session_not_live' });
  const dead = S.convComposer.ensure('s-dead2', container(), {});
  dead.input.value = 'gone';
  pmatchesSelector.pressEnter(dead);
  await pmatchesSelector.settle();
  assert.equal(dead.querySelector('.conv-composer-outcome').textContent, 'This session has ended — nothing was sent.');
  assert.equal(dead.input.value, 'gone', 'the text comes back');
  assert.equal(pmatchesSelector.outboxRows('s-dead2').length, 0, 'the failed row is retired after the restore');
});

test('a restore_deferred / activate_required answer is not impossible — the row stays waiting', async () => {
  const { container } = pmatchesSelector.setup();
  window.submitPrompt = () => Promise.resolve({ status: 'failed', reason: 'session_not_live', restore_deferred: true });
  const composer = S.convComposer.ensure('s-deferred', container(), {});
  composer.input.value = 'coming back';
  pmatchesSelector.pressEnter(composer);
  await pmatchesSelector.settle();
  const row = pmatchesSelector.outboxRows('s-deferred')[0];
  assert.ok(row, 'the row is kept');
  assert.equal(row.state, 'waiting', 'the session will be revived, so the row waits');
  assert.equal(composer.input.value, '', 'and the prompt is durably held');
  assert.equal(composer.parentNode.querySelector('.conv-outbox-row-badge').textContent, 'Queued');
});

// ============================================================================
// The shared send-refusal copy table (merged into this suite).
//
// The three sentences were extracted VERBATIM from the phone's own table in public/m/app.js
// `remoteSendErrorMessage`. This section proves that two ways:
//
//   1. the literals below are the strings the phone shipped BEFORE the extraction (a hard-coded
//      expectation, so a drift in either direction is a failure — the same shape
//      tests/mobile-send-outcome-matrix.test.js uses for its own copy);
//   2. the REAL m/app.js function, lifted through the shared vm helper exactly as
//      tests/terminal-draft-auth.01.test.js lifts it, renders the same bytes for each code — so the
//      phone's own source, not an assertion about the module, is what is being compared.
// ============================================================================

// VERBATIM — what public/m/app.js:12155-12157 returned before the extraction.
S.PHONE_LITERALS = {
  session_busy: 'The agent is still working. This reply will stay queued and retry automatically.',
  session_input_in_flight: 'Another phone reply is already being delivered. This reply will retry automatically.',
  session_waiting_for_approval: 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.',
};

test('each phone string is byte-identical to the literal m/app.js shipped before the extraction', () => {
  for (const [code, literal] of Object.entries(S.PHONE_LITERALS)) {
    assert.equal(S.sendRefusalCopy.line(code), literal, code);
    assert.equal(S.sendRefusalCopy.COPY[code], literal, code + ' (COPY)');
  }
  assert.deepEqual(Object.keys(S.sendRefusalCopy.COPY).sort(), Object.keys(S.PHONE_LITERALS).sort(),
    'the table carries exactly the phone\'s three codes — no invented sibling');
});

test('an unknown code falls back to the server\'s message, then to the code itself', () => {
  assert.equal(S.sendRefusalCopy.line('machine_restarting', { message: 'Box A is restarting.' }), 'Box A is restarting.');
  assert.equal(S.sendRefusalCopy.line('machine_restarting'), 'Not sent — machine_restarting.');
  assert.equal(S.sendRefusalCopy.line(''), 'Not sent — .');
  assert.equal(S.sendRefusalCopy.line(null), 'Not sent — .');
  assert.equal(S.sendRefusalCopy.line(undefined), 'Not sent — .');
  assert.equal(S.sendRefusalCopy.line(null, { message: 'named' }), 'named');
  assert.equal(S.sendRefusalCopy.line(12345), 'Not sent — 12345.');
  // A code that is a known PREFIX of a table key is NOT the key: the table is exact-match only.
  assert.equal(S.sendRefusalCopy.line('session_busy_extra'), 'Not sent — session_busy_extra.');
  assert.equal(S.sendRefusalCopy.line({}), 'Not sent — [object Object].');
  assert.equal(S.sendRefusalCopy.line('session_busy', { message: 'ignored' }), S.PHONE_LITERALS.session_busy,
    'the table wins over a caller message for a code it knows');
});

test('the table is frozen, dual-mode, and the m/app.js call sites name the canonical codes', () => {
  assert.ok(Object.isFrozen(S.sendRefusalCopy), 'the module export is frozen');
  assert.ok(Object.isFrozen(S.sendRefusalCopy.COPY), 'the copy table is frozen');
  const dual = S.__require.resolve('../public/js/send-refusal-copy.js');
  assert.equal(dual, path.join(S.__dirname, '..', 'public', 'js', 'send-refusal-copy.js'));
  // The browser arm: public/index.html and public/m/index.html both load this file as a classic script.
  const source = S.readFileSync(dual, 'utf8');
  assert.match(source, /^\/\/@provides: CTMSendRefusalCopy$/m, 'declares the global it provides');
  assert.match(source, /root\.CTMSendRefusalCopy = api;/, 'installs the browser global');
  assert.match(source, /module\.exports = api;/, 'and the node export');

  // The phone keeps its decorator-tolerant guards and asks the table for the canonical code it proved.
  const app = S.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  for (const code of Object.keys(S.PHONE_LITERALS)) {
    assert.ok(app.includes(`window.CTMSendRefusalCopy.line('${code}')`), `${code} renders through the table`);
    assert.equal(app.includes(S.PHONE_LITERALS[code]), false, `${code}'s sentence no longer lives inline in app.js`);
  }
});

test('the phone\'s own formatter renders each refusal byte-identically through the table', () => {
  const sendError = pmatchesSelector.phoneSendErrorFormatter().remoteSendErrorMessage;
  const payloads = {
    session_busy: { status: 409, payload: { result: { result: { ok: false, error: 'session_busy' } }, activate_required: true } },
    session_input_in_flight: { status: 400, payload: { error: 'session_input_in_flight' } },
    session_waiting_for_approval: { status: 400, payload: { error: 'session_waiting_for_approval' } },
  };
  for (const [code, err] of Object.entries(payloads)) {
    assert.equal(sendError(err), S.PHONE_LITERALS[code], code + ' through public/m/app.js');
  }
  // The decorator-tolerant guards still match a decorated code, and still render the canonical sentence.
  assert.equal(sendError({ status: 409, payload: { error: 'session_busy: still streaming' } }), S.PHONE_LITERALS.session_busy);
  assert.equal(sendError({ status: 400, payload: { error: 'wrapped/session_input_in_flight' } }), S.PHONE_LITERALS.session_input_in_flight);
  // The branches AROUND the three are untouched: they never consult the table.
  assert.equal(sendError({ status: 400, payload: { error: 'approval_gone' } }), 'This request expired before your answer arrived.');
  assert.equal(sendError({ status: 400, payload: { error: 'remote_action_not_enabled' } }), 'This action is not enabled from phone yet.');
  assert.equal(sendError({ status: 403, payload: { error: 'insufficient_scope' } }), 'This phone is not authorized for that action. Pair again or add the respond scope where this phone was paired.');
});