'use strict';
// @test-inputs: ../public/js/terminal/conv-composer-slash.js ../public/js/terminal/conv-composer.js ../public/js/agent-ui-primitives.js ../public/js/core/client-platform.js ../public/js/prompts.js ../public/index.html
//
// The Conv
// composer's "/" skill picker.
//
// Two REAL sources are driven, not re-implementations:
//   - `public/js/prompts.js` runs in a `vm` sandbox (the harness
//     tests/composer-keystroke-hygiene.test.js already uses for the same picker) so the path, the
//     debounce, the cache, the Arrow/Enter/Tab/Escape contract and the insert are PE's own; and
//   - `public/js/agent-ui-primitives.js` createComposer builds the composer against the DOM shim
//     tests/conv-composer.test/parts/01-matches-selector.js shares with the shelf tests, so the Enter
//     handler this module must out-rank is the shipped one.
//
// DOM event capture is emulated the way the platform orders it: the composer root's capture listener
// runs first, and the textarea's target listeners only run if the event was not stopped.

const S = require('./conv-composer.test/state');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const promptsSource = fs.readFileSync(path.join(root, 'public', 'js', 'prompts.js'), 'utf8');
// The two private-state factories prompts.js instantiates at load (tests/composer-keystroke-hygiene.test.js
// loads the same TWO modules for the same picker).
const PEPrivatePreferences = require('../public/js/pe-private-preferences');
const PEPrivateContentLifetime = require('../public/js/pe-private-content-lifetime');

S.AgentUIPrimitives = require('../public/js/agent-ui-primitives');
S.CtmClientPlatform = require('../public/js/core/client-platform.js');
// The outbox fixtures the shared DOM setup (tests/conv-composer.test/parts/01-matches-selector.js
// setup()) installs; the composer is never mounted here, but setup() builds the durable outbox global.
S.PromptOutboxFactory = require('../public/js/prompt-outbox.js');
S.PromptOutboxDrain = require('../public/js/prompt-outbox-drain.js');
S.sendRefusalCopy = require('../public/js/send-refusal-copy.js');
S.SessionPhase = require('../public/js/session-phase.js');
S.capsById = new Map();
S.toasts = [];
S.submittedPrompts = [];
global.toast = (message, options) => { S.toasts.push({ message, options }); };
global._sessionClientCapsFor = (id) => S.capsById.get(id) || null;

global.window = global;
global.AgentUIPrimitives = S.AgentUIPrimitives;
global.CtmClientPlatform = S.CtmClientPlatform;
global.state = { sessions: new Map(), token: 'test-token' };

const Slash = require('../public/js/terminal/conv-composer-slash.js');
const p = require('./conv-composer.test/parts/01-matches-selector');

// ============================================================================
// A `vm` harness around the REAL prompts.js picker (copied, trimmed, from
// tests/composer-keystroke-hygiene.test.js:119-260 — that file owns the full version for its own
// assertions; this one only needs the picker and its anchor).
// ============================================================================
function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { at: now + Number(delay || 0), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    tick(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
  };
}

function classList() {
  const values = new Set();
  return {
    add(...names) { names.forEach((name) => values.add(name)); },
    remove(...names) { names.forEach((name) => values.delete(name)); },
    toggle(name, force) {
      if (force === undefined) force = !values.has(name);
      if (force) values.add(name); else values.delete(name);
      return force;
    },
    contains(name) { return values.has(name); },
  };
}

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createPromptModuleHarness(fetchImpl) {
  const clock = createClock();
  const pickerItems = [];
  const windowListeners = new Map();
  const body = { appendChild(el) { el.parentElement = body; return el; } };
  const picker = { style: {}, dataset: {}, parentElement: null };
  const list = {
    style: {},
    children: pickerItems,
    appendChild(el) { pickerItems.push(el); },
    set textContent(value) { if (value === '') pickerItems.length = 0; },
  };
  const document = {
    body,
    activeElement: null,
    addEventListener() {},
    getElementById(id) {
      if (id === 'slash-picker') return picker;
      if (id === 'slash-picker-list') return list;
      return null;
    },
    querySelectorAll(selector) {
      return selector === '#slash-picker-list .slash-picker-item' ? pickerItems : [];
    },
    createElement() {
      return { className: '', classList: classList(), dataset: {}, style: {}, children: [], appendChild(el) { this.children.push(el); } };
    },
  };
  const reliabilityContext = { AbortController, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout };
  reliabilityContext.window = reliabilityContext;
  vm.runInNewContext(`${fs.readFileSync(path.join(root, 'public', 'js', 'net-reliability.js'), 'utf8')}\nglobalThis.__reliability = CTMNetReliability;`, reliabilityContext);
  const context = {
    AbortController,
    Event,
    Node: { TEXT_NODE: 3 },
    URLSearchParams,
    console,
    document,
    fetch: fetchImpl,
    getCookie: () => '',
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      fetch: fetchImpl,
      getSelection: () => null,
      addEventListener(type, callback) {
        const callbacks = windowListeners.get(type) || [];
        callbacks.push(callback);
        windowListeners.set(type, callbacks);
      },
      PromptEditorModes: null,
      PEPrivatePreferences,
      PEPrivateContentLifetime,
      CTMNetReliability: reliabilityContext.__reliability,
      CTMRootPrivateAccess: null,
    },
    API: () => Promise.resolve(null),
    peState: { editorMode: 'rich', mdSub: 'split', expandedGroups: new Set(), collapsedLifecycle: new Set() },
    applyEditorMode() {}, scheduleAutoSave() {}, flushMdRender() {}, richEditorHtml() { return ''; },
    htmlToMarkdown: (value) => value, markdownToHtml: (value) => value, getMdRenderedText: () => '',
    promptRequest: async () => [], renderPromptList() {}, showPromptActionError() {}, renderDomainNav() {}, renderFolderTree() {},
    invalidateSearchCache() {}, applyZoom() {}, setEditorFont() {}, _timeAgo: () => '', escHtml: (value) => String(value),
    loadPrompts: async () => {}, shouldPreserveActivePromptEditor: () => false,
    _flushMdRender() {}, cleanPastedHtml: (value) => value, showView() {},
  };
  context.globalThis = context;
  vm.runInNewContext(`${promptsSource}\nglobalThis.__PE = PE;`, context, { filename: 'public/js/prompts.js' });
  return {
    PE: context.__PE,
    clock,
    picker,
    pickerItems,
    document,
    fetchCalls: [],
  };
}

// ============================================================================
// The composer + the module under test.
// ============================================================================
function buildComposer() {
  const spies = { submits: [], stops: 0, drafts: [] };
  const composer = S.AgentUIPrimitives.createComposer({
    document: S.documentShim,
    onSubmit: (mode, text) => spies.submits.push({ mode, text }),
    onStop: () => { spies.stops += 1; },
    onDraft: (value) => spies.drafts.push(value),
  });
  // Real DOM semantics the shim lacks: selectSlashItem dispatches an `input` event after it rewrites
  // the value (so the composer draft persists), and the picker measures the textarea.
  composer.input.dispatchEvent = (event) => {
    (composer.input._listeners[event.type] || []).forEach((fn) => fn(event));
  };
  composer.input.getBoundingClientRect = () => ({ left: 20, right: 420, top: 700, bottom: 740 });
  composer.input.selectionStart = 0;
  composer.input.selectionEnd = 0;
  return { composer, spies };
}

/** Type a value into the textarea and fire its real `input` listeners (primitive draft + module). */
function typeInto(composer, value) {
  composer.input.value = value;
  composer.input.selectionStart = composer.input.selectionEnd = value.length;
  (composer.input._listeners.input || []).forEach((fn) => fn({ type: 'input' }));
}

/**
 * Send one keydown through the composed handlers in platform order: the composer root's CAPTURE
 * listener first, then the textarea's own listeners unless propagation was stopped.
 */
function pressKey(composer, fields) {
  const event = {
    type: 'keydown',
    key: '',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: composer.input,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.propagationStopped = true; },
    ...fields,
  };
  (composer._listeners.keydown || []).forEach((fn) => fn(event));
  if (!event.propagationStopped) (composer.input._listeners.keydown || []).forEach((fn) => fn(event));
  return event;
}

/** attach() + a fresh PE, with the sandbox wired as the page global. */
function attachHarness(fetchImpl, ctx) {
  const harness = createPromptModuleHarness(fetchImpl);
  const { composer, spies } = buildComposer();
  global.PE = harness.PE;
  const detach = Slash.attach(composer, ctx || { sessionId: 's-conv', agent: 'codex', cwd: '/repo/a' });
  return { harness, composer, spies, detach };
}

function openBareSlash(harness, composer) {
  typeInto(composer, '/');
  harness.clock.tick(200);
}

test.beforeEach(() => {
  // The shared DOM/session shim (parts/01-matches-selector.js setup); a fresh document + session map
  // per test, exactly as the shelf tests do.
  p.setup();
  delete global.PE;
});

test.afterEach(() => {
  delete global.PE;
  delete global._clientAgentTypeForSession;
});

// ============================================================================
// The request path carries agent, cwd and sessionId (machine view).
// ============================================================================

test('a bare "/" opens the picker and fetches the top list with q, agent, cwd and sessionId', async () => {
  const requests = [];
  const { harness, composer } = attachHarness((url) => {
    requests.push(url);
    return Promise.resolve({ json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 3, source: 'skill' }]) });
  });

  openBareSlash(harness, composer);
  await flushPromises();

  assert.equal(requests.length, 1, 'exactly one autocomplete request');
  assert.match(requests[0], /\/api\/skills\/autocomplete\?/);
  assert.match(requests[0], /(?:^|[?&])q=(?:&|$)/, 'an empty query is sent');
  assert.match(requests[0], /(?:^|[?&])agent=codex(?:&|$)/);
  assert.match(requests[0], /(?:^|[?&])cwd=%2Frepo%2Fa(?:&|$)/);
  assert.match(requests[0], /(?:^|[?&])sessionId=s-conv(?:&|$)/, 'the machine view key is sent');
  assert.equal(harness.picker.style.display, 'block', '#slash-picker is shown');
  assert.equal(harness.pickerItems.length, 1, 'the top list is rendered');
  assert.equal(harness.pickerItems[0].children[0].textContent, '/ctm-dev', 'the item text is the trigger + name');
});

test('a typed query filters through the same path (and the cache key includes sessionId)', async () => {
  const requests = [];
  const { harness, composer } = attachHarness((url) => {
    requests.push(url);
    return Promise.resolve({ json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 3 }]) });
  });

  typeInto(composer, '/ctm');
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(requests.length, 1);
  assert.match(requests[0], /(?:^|[?&])q=ctm(?:&|$)/);

  // A different session is a different machine view => a different cache entry => a second request.
  composer.input.dataset.skillSessionId = 's-other';
  harness.PE.checkSlashTriggerAtCursor(composer.input);
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(requests.length, 2, 'sessionId is part of the cache key');
});

test('WITHOUT the flag (a bare "/") the picker does not open and nothing is fetched', async () => {
  const requests = [];
  const { composer } = buildComposer();
  const harness = createPromptModuleHarness((url) => { requests.push(url); return Promise.resolve({ json: () => Promise.resolve([]) }); });

  // The composer as the prompt editor / queue panel / Memda composer build it: no open-on-empty flag.
  composer.input.dataset.skillAgent = 'codex';
  composer.input.dataset.skillCwd = '/repo/a';
  typeInto(composer, '/');
  harness.PE.checkSlashTriggerAtCursor(composer.input);
  harness.clock.tick(200);
  await flushPromises();

  assert.equal(requests.length, 0, 'a bare "/" never triggers a lookup without the opt-in flag');
  assert.notEqual(harness.picker.style.display, 'block', 'the picker stays hidden');

  // One letter is enough, with or without the flag.
  typeInto(composer, '/c');
  harness.PE.checkSlashTriggerAtCursor(composer.input);
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(requests.length, 1, 'the old "needs one letter" behaviour is unchanged');
});

// ============================================================================
// Arrow navigation, Enter/Tab insert, Escape closes; the primitive's own
// submit/stop must not fire.
// ============================================================================

test('ArrowDown + Enter inserts "/name " and the primitive submit is NOT invoked', async () => {
  const { harness, composer, spies } = attachHarness(() => Promise.resolve({
    json: () => Promise.resolve([
      { name: 'first', frequency: 5, source: 'skill' },
      { name: 'second', frequency: 1, source: 'skill' },
    ]),
  }));

  openBareSlash(harness, composer);
  await flushPromises();
  assert.equal(harness.pickerItems.length, 2);

  const arrow = pressKey(composer, { key: 'ArrowDown' });
  assert.equal(arrow.defaultPrevented, true, 'ArrowDown is consumed by the picker');
  assert.equal(arrow.propagationStopped, true, 'ArrowDown never reaches the textarea handler');

  const enter = pressKey(composer, { key: 'Enter' });
  assert.equal(enter.defaultPrevented, true);
  assert.equal(enter.propagationStopped, true);
  assert.equal(spies.submits.length, 0, 'the prompt is NOT sent by the picker Enter');
  assert.equal(composer.input.value, '/second ', 'the highlighted item replaced the trigger');
  assert.equal(composer.input.selectionStart, '/second '.length, 'the caret sits after the space');
  assert.notEqual(harness.picker.style.display, 'block', 'the picker closes after an insert');

  // selectSlashItem fired a real `input` event, so the composer draft saw the inserted text.
  assert.ok(spies.drafts.includes('/second '), 'the insert fired an input event (draft persists)');
});

test('Tab inserts too, and Escape closes without clearing the text and without onStop', async () => {
  const { harness, composer, spies } = attachHarness(() => Promise.resolve({
    json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0, source: 'skill' }]),
  }));

  openBareSlash(harness, composer);
  await flushPromises();
  const tab = pressKey(composer, { key: 'Tab' });
  assert.equal(tab.defaultPrevented, true);
  assert.equal(composer.input.value, '/ctm-dev ');
  assert.equal(spies.submits.length, 0);

  // Re-open, then Escape.
  typeInto(composer, '/ct');
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(harness.picker.style.display, 'block');
  const esc = pressKey(composer, { key: 'Escape' });
  assert.equal(esc.defaultPrevented, true);
  assert.equal(esc.propagationStopped, true, 'Escape never reaches the primitive onStop handler');
  assert.equal(composer.input.value, '/ct', 'Escape does not clear the text');
  assert.equal(spies.stops, 0, 'Escape did not stop the run');
  assert.notEqual(harness.picker.style.display, 'block');
});

test('with the picker closed, Enter still submits through the primitive', async () => {
  const { composer, spies } = attachHarness(() => Promise.resolve({ json: () => Promise.resolve([]) }));

  typeInto(composer, 'plain prompt');
  const enter = pressKey(composer, { key: 'Enter' });
  assert.equal(enter.propagationStopped, false, 'nothing consumed the key');
  assert.equal(spies.submits.length, 1, 'the primitive submit ran');
  assert.deepEqual(spies.submits[0], { mode: 'send', text: 'plain prompt' });
});

test('a modified Enter (shift/cmd) is never taken by the picker even while it is open', async () => {
  const { harness, composer, spies } = attachHarness(() => Promise.resolve({
    json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0 }]),
  }));
  openBareSlash(harness, composer);
  await flushPromises();

  for (const modifier of ['shiftKey', 'metaKey', 'ctrlKey']) {
    const event = pressKey(composer, { key: 'Enter', [modifier]: true });
    assert.equal(event.propagationStopped, false, `${modifier}+Enter reaches the composer`);
    assert.equal(harness.picker.style.display, 'block', 'the picker stays open on a modified Enter');
  }
  // Shift+Enter is a newline for the primitive; meta/ctrl+Enter is its own submit — two submits total.
  assert.equal(spies.submits.length, 2, 'the primitive saw the meta/ctrl Enters it owns');
});

// ============================================================================
// Unlisted shapes (paths the acceptance list does not name).
// ============================================================================

test('unlisted: a keydown aimed at another element is not hijacked while the picker is open', async () => {
  const { harness, composer, spies } = attachHarness(() => Promise.resolve({
    json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0 }]),
  }));
  openBareSlash(harness, composer);
  await flushPromises();

  const elsewhere = { key: 'Enter', target: { tagName: 'BUTTON' }, preventDefault() {}, stopPropagation() {} };
  (composer._listeners.keydown || []).forEach((fn) => fn(elsewhere));
  assert.equal(harness.picker.style.display, 'block', 'a key from another node leaves an open picker alone');
  assert.equal(spies.submits.length, 0);
});

test('unlisted: with no window.PE the module is a no-op (no crash, detach is safe)', () => {
  const { composer, spies } = buildComposer();
  delete global.PE;
  const detach = Slash.attach(composer, { sessionId: 's-x', agent: 'claude' });
  assert.doesNotThrow(() => { typeInto(composer, '/'); pressKey(composer, { key: 'Enter' }); });
  assert.equal(spies.submits.length, 1, 'with no PE the composer behaves exactly as before (Enter submits)');
  assert.doesNotThrow(() => detach());
});

test('unlisted: a throwing PE never breaks typing or the key path', () => {
  const { composer, spies } = buildComposer();
  global.PE = {
    checkSlashTriggerAtCursor() { throw new Error('boom'); },
    onSlashPickerKeydown() { throw new Error('boom'); },
    isSlashPickerOpenFor() { return true; },
    hideSlashPicker() {},
  };
  Slash.attach(composer, { sessionId: 's-boom', agent: 'codex' });
  assert.doesNotThrow(() => typeInto(composer, '/'));
  assert.doesNotThrow(() => pressKey(composer, { key: 'Enter' }));
  assert.equal(spies.submits.length, 1, 'a picker failure falls through to the normal composer submit');
  delete global.PE;
});

test('unlisted: the picker owned by ANOTHER input does not take this composer\'s Enter', async () => {
  const { harness, composer, spies } = attachHarness(() => Promise.resolve({
    json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0 }]),
  }));
  // A different input owns the open picker (the prompt editor's contenteditable case).
  const other = { isContentEditable: false, tagName: 'TEXTAREA', value: '/c', selectionStart: 2, selectionEnd: 2,
    dataset: { skillAgent: 'codex' }, getBoundingClientRect: () => ({ left: 0, right: 100, top: 10, bottom: 30 }), focus() {} };
  harness.PE.checkSlashTriggerAtCursor(other);
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(harness.picker.style.display, 'block');

  // The composer is focused and has text, but its own trigger never fired, so it does not own the
  // picker: its Enter must reach the primitive (one visible owner at a time).
  composer.input.value = 'hello';
  const enter = pressKey(composer, { key: 'Enter' });
  assert.equal(enter.propagationStopped, false, 'the other owner does not take this composer\'s key');
  assert.equal(spies.submits.length, 1);

  // Typing in the composer re-triggers for THIS input, which then takes ownership (PE arbitrates).
  typeInto(composer, '/ct');
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(harness.PE.isSlashPickerOpenFor(composer.input), true, 'the composer now owns the picker');
  const owned = pressKey(composer, { key: 'Enter' });
  assert.equal(owned.propagationStopped, true);
});

test('unlisted: detach() removes every listener the module added', async () => {
  const requests = [];
  const { harness, composer, detach } = attachHarness((url) => { requests.push(url); return Promise.resolve({ json: () => Promise.resolve([]) }); });
  detach();
  typeInto(composer, '/c');
  harness.clock.tick(200);
  await flushPromises();
  assert.equal(requests.length, 0, 'no lookup after detach');
  assert.equal((composer._listeners.keydown || []).length, 0, 'the capture keydown listener is gone');
});

// ============================================================================
// ctxForSession / normalizeSkillAgent.
// ============================================================================

test('ctxForSession reads agent and cwd from the live session map (with guards)', () => {
  global.state.sessions = new Map([
    ['s-1', { meta: { agentType: 'claude-code', cwd: '/repo/one' } }],
    ['s-2', { meta: { cmd: 'codex' }, project: '/repo/two' }],
    ['s-3', {}],
  ]);
  assert.deepEqual(Slash.ctxForSession('s-1'), { sessionId: 's-1', agent: 'claude', cwd: '/repo/one' });
  assert.deepEqual(Slash.ctxForSession('s-2'), { sessionId: 's-2', agent: 'codex', cwd: '/repo/two' });
  assert.deepEqual(Slash.ctxForSession('s-3'), { sessionId: 's-3', agent: '', cwd: '' });
  assert.deepEqual(Slash.ctxForSession('missing'), { sessionId: 'missing', agent: '', cwd: '' });
});

test('ctxForSession prefers the page classifier and reports a shell as an empty agent', () => {
  global.state.sessions = new Map([['s-9', { meta: {} }]]);
  global._clientAgentTypeForSession = () => 'opencode';
  assert.equal(Slash.ctxForSession('s-9').agent, 'opencode');
  global._clientAgentTypeForSession = () => 'shell';
  assert.equal(Slash.ctxForSession('s-9').agent, '', 'a plain shell has no skill list');
});

test('normalizeSkillAgent matches the phone ladder', () => {
  assert.equal(Slash.normalizeSkillAgent('claude-code'), 'claude');
  assert.equal(Slash.normalizeSkillAgent('Codex'), 'codex');
  assert.equal(Slash.normalizeSkillAgent('open-code'), 'opencode');
  assert.equal(Slash.normalizeSkillAgent('gemini-cli'), 'gemini');
  assert.equal(Slash.normalizeSkillAgent('/usr/bin/dsh'), 'dsh');
  assert.equal(Slash.normalizeSkillAgent('deepseek'), 'dsh');
  assert.equal(Slash.normalizeSkillAgent('memda'), 'memda');
  assert.equal(Slash.normalizeSkillAgent('  weird  '), 'weird');
});
