'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSession() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const elements = new Map();
  const announcements = [];
  const timers = [];
  let now = 10_000;
  let rootActive = true;

  class FakeDate extends Date {
    static now() { return now; }
  }

  function makeElement(tagName) {
    const attributes = {};
    const children = [];
    let textContent = '';
    return {
      tagName: String(tagName || 'div').toUpperCase(),
      className: '',
      parentNode: null,
      children,
      get textContent() { return textContent; },
      set textContent(value) {
        textContent = String(value || '');
        if (attributes['aria-live'] === 'polite' && textContent) {
          announcements.push({ at: now, text: textContent });
        }
      },
      set id(value) {
        this._id = String(value);
        elements.set(this._id, this);
      },
      get id() { return this._id || ''; },
      setAttribute(name, value) { attributes[name] = String(value); },
      getAttribute(name) { return attributes[name] || null; },
      appendChild(child) {
        child.parentNode = this;
        children.push(child);
        if (child.id) elements.set(child.id, child);
        return child;
      },
      querySelector(selector) {
        if (selector.startsWith('#')) return elements.get(selector.slice(1)) || null;
        return children.find((child) => `.${child.className}` === selector) || null;
      },
    };
  }

  const root = makeElement('section');
  root.id = 'memda-session-live-session';
  root.classList = { contains: (name) => name === 'active' && rootActive };
  const body = makeElement('body');
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    body,
    createElement: makeElement,
    getElementById(id) { return elements.get(id) || null; },
    addEventListener() {},
  };
  const setTimeout = (fn, delay) => {
    const timer = { fn, delay: Number(delay) || 0, cleared: false };
    timers.push(timer);
    return timer;
  };
  const clearTimeout = (timer) => { if (timer) timer.cleared = true; };
  const state = { sessions: new Map(), activeTab: 'live-session' };
  const sandbox = {
    window: { addEventListener() {} },
    document,
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date: FakeDate,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send() {},
    state,
    escHtml: String,
    DOMPurify: { sanitize: String },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  state.sessions.set('live-session', {
    id: 'live-session',
    meta: { type: 'memda' },
    container: root,
  });

  function runNextTimer() {
    const timer = timers.find((candidate) => !candidate.cleared && typeof candidate.fn === 'function');
    assert.ok(timer, 'expected a pending announcement timer');
    timer.cleared = true;
    now += timer.delay;
    timer.fn();
  }

  return {
    WS: sandbox.window.MemdaSession,
    state,
    root,
    announcements,
    timers,
    runNextTimer,
    setNow(value) { now = value; },
    setRootActive(value) { rootActive = !!value; },
  };
}

test('active session announcements are polite, unique, deduped, and at least two seconds apart', () => {
  const harness = loadMemdaSession();
  assert.equal(typeof harness.WS._announceActivityPhaseForTest, 'function');

  const announce = harness.WS._announceActivityPhaseForTest;
  assert.equal(announce('live-session', 'waiting'), true, 'visible initial phase announces');
  announce('live-session', 'waiting');
  harness.setNow(10_100);
  announce('live-session', 'tool_call');
  harness.setNow(10_200);
  announce('live-session', 'answer');
  harness.setNow(10_300);
  announce('live-session', 'completed');

  while (harness.announcements.length < 4) harness.runNextTimer();

  assert.deepEqual(harness.announcements.map((entry) => entry.text), [
    'Memda is waiting for the first model event.',
    'Memda is using a tool.',
    'Memda is answering.',
    'Memda completed.',
  ]);
  for (let index = 1; index < harness.announcements.length; index += 1) {
    assert.ok(
      harness.announcements[index].at - harness.announcements[index - 1].at >= 2_000,
      'announcements are throttled by at least two seconds',
    );
  }
  assert.equal(
    harness.root.children.filter((child) => child.getAttribute('aria-live') === 'polite').length,
    1,
    'one live region is reused for the session',
  );
});

test('completion remains queued behind throttled phases', () => {
  const harness = loadMemdaSession();
  assert.equal(typeof harness.WS._announceActivityPhaseForTest, 'function');
  const announce = harness.WS._announceActivityPhaseForTest;

  announce('live-session', 'waiting');
  harness.setNow(10_050);
  announce('live-session', 'completed');
  harness.runNextTimer();

  assert.equal(harness.announcements.at(-1).text, 'Memda completed.');
});

test('inactive Memda sessions do not announce or queue stale phases', () => {
  const harness = loadMemdaSession();
  assert.equal(typeof harness.WS._announceActivityPhaseForTest, 'function');
  harness.state.activeTab = 'another-session';
  harness.setRootActive(false);

  harness.WS._announceActivityPhaseForTest('live-session', 'waiting');
  harness.WS._announceActivityPhaseForTest('live-session', 'completed');

  assert.deepEqual(harness.announcements, []);
  assert.equal(harness.timers.length, 0);
});

test('a new turn may announce the same initial phase after a failed prior turn', () => {
  const harness = loadMemdaSession();
  const announce = harness.WS._announceActivityPhaseForTest;
  const setGenerating = harness.WS._setGeneratingForTest;
  assert.equal(typeof setGenerating, 'function');

  setGenerating('live-session', true);
  announce('live-session', 'waiting');
  setGenerating('live-session', false);
  setGenerating('live-session', true);
  harness.setNow(12_100);
  announce('live-session', 'waiting');

  assert.deepEqual(harness.announcements.map((entry) => entry.text), [
    'Memda is waiting for the first model event.',
    'Memda is waiting for the first model event.',
  ]);
});

// The phase-transition wiring check formerly here is pinned declaratively in
// lint/source-pins.json as b3-memda-activity-announcer-wiring.
