'use strict';

// @test-inputs: ../public/m/index.html ../public/m/app.css

// public/js/memda/dictation.js is the ONLY thing that survives
// the Listening deletion on the client — inline composer dictation. It is one
// module, attached by all three composers (desktop chat, terminal path, phone),
// and its only server call is POST /api/memda/dictation/refine.
//
// The recogniser is faked (there is no Web Speech API in Node) and the transport
// is injected, so this pins the contract the three call sites rely on:
//   attach(composerEl, {api, lang, target}) -> {detach}
//   click starts/stops; final results append into the target;
//   `api.post('/dictation/refine', {text, lang})` replaces ONLY the dictated span;
//   a terminal-proxy target is never refined.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const parse5 = require('parse5');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaDictation = require('../public/js/memda/dictation.js');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// A fresh fake SpeechRecognition class per test: the module builds a NEW instance
// per launch, so the tests need to look up the one that is actually live.
function installWindow() {
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.started = false;
      this.stopped = false;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      instances.push(this);
    }
    start() {
      if (this.started) throw new Error('already started');
      this.started = true;
    }
    stop() { this.stopped = true; }
  }
  globalThis.window = { SpeechRecognition: FakeSpeechRecognition, webkitSpeechRecognition: null };
  globalThis.document = { createElement: shim.createElement, activeElement: null };
  // The module keeps one module-level session; a half-finished test must not leak
  // its recogniser or its interim text into the next one.
  MemdaDictation.stop();
  return {
    instances,
    live() {
      const live = instances.filter((sr) => sr.started && !sr.stopped);
      assert.equal(live.length, 1, 'exactly one recogniser should be running');
      return live[0];
    },
  };
}

// A dictation target with the two surfaces the module uses: `value` (textarea /
// input) and a working `dispatchEvent`. Tag names are upper-case, as the DOM
// reports them. (The shared shim's dispatchEvent assigns `event.target`, which
// throws for a native Event — its `target` is a getter-only accessor — so the
// targets here are plain objects that record what was fired at them.)
function makeTarget(value) {
  return {
    tagName: 'TEXTAREA',
    readOnly: false,
    value: value == null ? '' : value,
    scrollTop: 0,
    scrollHeight: 0,
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event && event.type); return true; },
    setSelectionRange() {},
  };
}

function finalEvent(transcript) {
  const result = [{ transcript }];
  result.isFinal = true;
  return { resultIndex: 0, results: [result] };
}

function interimEvent(transcript) {
  const result = [{ transcript }];
  result.isFinal = false;
  return { resultIndex: 0, results: [result] };
}

function recordingApi(replies) {
  const posts = [];
  const queue = (replies || []).slice();
  return {
    posts,
    post(path, body) {
      posts.push([path, body]);
      const next = queue.length ? queue.shift() : { text: '' };
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next);
    },
  };
}

test('attach adds exactly one mic button and detach removes it', () => {
  installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('');
  const handle = MemdaDictation.attach(composer, { api: recordingApi(), target, lang: 'en-US' });

  assert.equal(composer.children.length, 1, 'one button, no more');
  const button = composer.children[0];
  assert.equal(button.className, 'memda-dictation-mic');
  assert.equal(button.title, 'Dictate (Ctrl+Shift+R)');

  handle.detach();
  assert.equal(composer.children.length, 0, 'detach removes the button');
});

test('a click starts recognition into the resolved target and a second click stops it', () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('');
  const api = recordingApi();
  MemdaDictation.attach(composer, { api, target, lang: 'zh-CN' });
  const button = composer.children[0];

  button.click();
  const sr = win.live();
  assert.equal(sr.continuous, true);
  assert.equal(sr.interimResults, true);
  assert.equal(sr.lang, 'zh-CN', 'the lang option reaches the recogniser');
  assert.equal(MemdaDictation.isActive(), true);
  assert.ok(button.classList.contains('memda-dictation-mic-active'), 'the button shows it is listening');

  button.click();
  assert.equal(sr.stopped, true, 'the second click stops the recogniser');
  assert.equal(MemdaDictation.isActive(), false);
  assert.ok(!button.classList.contains('memda-dictation-mic-active'));
});

test('final results append into the target and refine replaces only the dictated span', async () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('note: ');
  const api = recordingApi([{ text: 'Hello, world.' }]);
  MemdaDictation.attach(composer, { api, target, lang: 'en-US' });

  composer.children[0].click();
  win.live().onresult(finalEvent('hello world'));

  assert.equal(target.value, 'note: hello world', 'the raw transcript lands first');
  assert.deepEqual(target.dispatched, ['input'], 'a bubbling input event lets the composer react');
  await flush();
  assert.equal(target.value, 'note: Hello, world.', 'the refined text replaces the dictated span only');
  assert.deepEqual(api.posts, [['/dictation/refine', { text: 'hello world', lang: 'en-US' }]]);
});

test('interim results preview in place without a refine call, and stop() commits them', () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('say: ');
  const api = recordingApi();
  MemdaDictation.attach(composer, { api, target, lang: 'en-US' });

  composer.children[0].click();
  win.live().onresult(interimEvent('partial words'));
  assert.equal(target.value, 'say: partial words');
  assert.equal(api.posts.length, 0, 'interim text is never refined');

  MemdaDictation.stop();
  assert.equal(target.value, 'say: partial words', 'the pending interim text is committed on stop');
  assert.equal(MemdaDictation.isActive(), false);
});

test('a terminal-proxy target is never refined and sends through send()', () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const writes = [];
  const target = { isTerminalProxy: true, getText: () => '', send: (text) => { writes.push(text); return true; } };
  const api = recordingApi();
  MemdaDictation.attach(composer, { api, target, lang: 'en-US' });

  composer.children[0].click();
  const sr = win.live();
  sr.onresult(finalEvent('deploy the branch'));
  sr.onresult(interimEvent('and then'));

  assert.deepEqual(writes, ['deploy the branch'], 'only final text reaches the PTY');
  assert.equal(api.posts.length, 0, 'terminal dictation is never refined');
});

test('a failing refine keeps the raw transcript (degraded, not lost)', async () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('');
  const api = recordingApi([new Error('provider down')]);
  MemdaDictation.attach(composer, { api, target, lang: 'en-US' });

  composer.children[0].click();
  win.live().onresult(finalEvent('keep me raw'));
  await flush();

  assert.equal(target.value, 'keep me raw');
  assert.equal(api.posts.length, 1);
});

test('an out-of-order refine still only rewrites its own span', async () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('');
  const pending = [];
  const api = { post: (path, body) => new Promise((resolve) => pending.push({ path, body, resolve })) };
  MemdaDictation.attach(composer, { api, target, lang: 'en-US' });

  composer.children[0].click();
  const sr = win.live();
  sr.onresult(finalEvent('first bit'));
  sr.onresult(finalEvent('second bit'));
  assert.equal(target.value, 'first bit second bit');

  // Answer the SECOND span first: offsets must shift, not clobber.
  pending[1].resolve({ text: 'Second bit.' });
  await flush();
  assert.equal(target.value, 'first bit Second bit.');
  pending[0].resolve({ text: 'First bit.' });
  await flush();
  assert.equal(target.value, 'First bit. Second bit.');
});

test('an edited span is left alone when the refine answer arrives', async () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const target = makeTarget('');
  const api = recordingApi([{ text: 'Refined text.' }]);
  MemdaDictation.attach(composer, { api, target, lang: 'en-US' });

  composer.children[0].click();
  win.live().onresult(finalEvent('raw text'));
  target.value = 'the user typed over it';
  await flush();

  assert.equal(target.value, 'the user typed over it', 'a user edit wins over the model');
});

test('detach stops an active dictation and is safe to call twice', () => {
  const win = installWindow();
  const composer = shim.makeElement('div');
  const handle = MemdaDictation.attach(composer, { api: null, target: makeTarget(''), lang: 'en-US' });

  composer.children[0].click();
  const sr = win.live();
  handle.detach();
  assert.equal(sr.stopped, true);
  assert.equal(MemdaDictation.isActive(), false);
  assert.doesNotThrow(() => handle.detach());
});

test('toggleFocused dictates into document.activeElement and stops on the next call', () => {
  const win = installWindow();
  const target = makeTarget('focus: ');
  globalThis.document.activeElement = target;

  assert.equal(MemdaDictation.toggleFocused({ api: null, lang: 'en-US' }), true);
  assert.equal(MemdaDictation.isActive(), true);
  win.live().onresult(finalEvent('from focus'));
  assert.equal(target.value, 'focus: from focus');

  assert.equal(MemdaDictation.toggleFocused(), false, 'the second call stops');
  assert.equal(MemdaDictation.isActive(), false);
});

test('toggleFocused falls back to the active terminal when nothing focusable is present', () => {
  const win = installWindow();
  const writes = [];
  globalThis.window._ctmGetActiveTerminal = () => ({ id: 'session-1' });
  globalThis.window._ctmSendToTerminal = (text) => { writes.push(text); return true; };
  globalThis.document.activeElement = null;

  assert.equal(MemdaDictation.toggleFocused({ api: null, lang: 'en-US' }), true);
  win.live().onresult(finalEvent('run the tests'));
  assert.deepEqual(writes, ['run the tests']);
  MemdaDictation.stop();
});

test('toggleFocused is a no-op with nothing to dictate into', () => {
  installWindow();
  globalThis.document.activeElement = null;
  assert.equal(MemdaDictation.toggleFocused({ api: null }), false);
  assert.equal(MemdaDictation.isActive(), false);
});

test('without Web Speech the button is inert instead of throwing', () => {
  globalThis.window = {};
  globalThis.document = { createElement: shim.createElement, activeElement: null };
  const composer = shim.makeElement('div');
  const target = makeTarget('');
  MemdaDictation.attach(composer, { api: null, target, lang: 'en-US' });

  assert.equal(MemdaDictation.isSupported(), false);
  assert.doesNotThrow(() => composer.children[0].click());
  assert.equal(MemdaDictation.isActive(), false);
  assert.equal(target.value, '');
});

test('a function target is resolved at press time (the topbar mic dictates into whatever has focus)', () => {
  const win = installWindow();
  const slot = shim.makeElement('span');
  const first = makeTarget('');
  const second = makeTarget('');
  let current = first;
  MemdaDictation.attach(slot, { api: recordingApi(), target: () => current, lang: 'en-US' });
  const button = slot.children[0];

  button.click();
  win.live().onresult(finalEvent('one'));
  button.click();
  assert.match(first.value, /one/);

  current = second;
  button.click();
  win.live().onresult(finalEvent('two'));
  button.click();
  assert.match(second.value, /two/, 'the second press resolves the target again');
  assert.doesNotMatch(first.value, /two/);
});

test('pressing the mic does not take focus from the composer (pointerdown is cancelled)', () => {
  installWindow();
  const slot = shim.makeElement('span');
  MemdaDictation.attach(slot, { api: recordingApi(), target: makeTarget(''), lang: 'en-US' });
  const button = slot.children[0];
  let prevented = false;
  button.dispatchEvent({ type: 'pointerdown', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(MemdaDictation.focusedTarget, MemdaDictation._test.focusedTarget, 'focusedTarget is exported for the topbar mic');
});

test('focusedTarget accepts text and search inputs, not other input types', () => {
  installWindow();
  const mk = (type) => ({ tagName: 'INPUT', type, readOnly: false, value: '' });
  for (const [type, ok] of [['text', true], ['search', true], ['', true], ['checkbox', false], ['password', false]]) {
    globalThis.document.activeElement = mk(type);
    const t = MemdaDictation.focusedTarget();
    assert.equal(!!(t && t.tagName === 'INPUT'), ok, `type=${type || '(none)'}`);
  }
});

// ── The phone call site's host slot ──────────────────────────────────
//
// An earlier change put the phone's `<span id="detail-mic-slot">` INSIDE
// `.composer-field`. That field is a single-column grid with a 5px gap
// (public/m/app.css), so the slot became a composer row of its own — and the
// phone's global `button { min-height: 44px }` floor then stretched the shared
// 28px `.memda-dictation-mic` (public/css/memda.css) to 28 x 44, under the 44px
// width the render spec measures. The phone hosts the mic the way the desktop chat row
// does: in the composer's CONTROL ROW, between the field and Send. This is the
// static half of the contract; the rendered 44 x 44 is measured by
// tests/rendering/scenarios/mobile-ergonomics.spec.js.

function readProduct(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

// Ancestor chain, nearest first, for a node found by `id`.
function findPathById(node, id, trail = []) {
  const next = trail.concat(node);
  if ((node.attrs || []).some((a) => a.name === 'id' && a.value === id)) return next;
  for (const child of node.childNodes || []) {
    const found = findPathById(child, id, next);
    if (found) return found;
  }
  return null;
}

function classesOf(node) {
  const attr = (node.attrs || []).find((a) => a.name === 'class');
  return attr ? attr.value.split(/\s+/) : [];
}

// The declaration block of one exact selector, e.g. '\n.composer {'.
function cssBlockFor(css, selector) {
  const start = css.indexOf('\n' + selector + ' {');
  assert.ok(start >= 0, `public/m/app.css must declare ${selector}`);
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('}', open));
}

test('the phone composer hosts the mic in its control row, not in the field grid', () => {
  const doc = parse5.parse(readProduct('public/m/index.html'));
  const trail = findPathById(doc, 'detail-mic-slot');
  assert.ok(trail, 'public/m/index.html must keep the phone mic slot (#detail-mic-slot)');
  const slot = trail[trail.length - 1];
  const parent = trail[trail.length - 2];
  const parentId = (parent.attrs || []).find((a) => a.name === 'id');
  assert.equal(parentId && parentId.value, 'detail-composer',
    'the mic slot is a child of the composer form, so it shares the send button\'s row');
  assert.ok(!trail.some((n) => classesOf(n).includes('composer-field')),
    'the mic must not be a grid item of .composer-field (single column, 5px gap = a row of its own)');
  const siblings = (parent.childNodes || []).filter((n) => n.tagName);
  const send = siblings.find((n) => (n.attrs || []).some((a) => a.name === 'id' && a.value === 'detail-send'));
  assert.equal(siblings[siblings.indexOf(slot) + 1], send,
    'the mic sits immediately before Send, like .memda-chat-input-row on the desktop');

  const css = readProduct('public/m/app.css');
  // The mic is the send button's
  // twin — one 52 px square, one size down (44 px) in compact landscape — under the `:where(.composer)`
  // selector that keeps the shared sheet's own state rules winning.
  const micRule = cssBlockFor(css, ':where(.composer) .memda-dictation-mic');
  assert.match(micRule, /width:\s*52px/, 'the phone mic is one 52px square, the send button\'s twin');
  assert.match(micRule, /height:\s*52px/, 'and on the height axis (the shared rule is 28px)');
  assert.match(cssBlockFor(css, '.composer'), /grid-template-columns:[\s\S]*\bauto\b/,
    'the mic owns a content-sized column of the composer row (it collapses when dictation is unavailable)');
});
