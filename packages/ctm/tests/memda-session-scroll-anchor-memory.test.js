'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSession(area, root) {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: 'scroll-session' };
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    getElementById(id) {
      if (id === 'memda-messages-scroll-session') return area;
      if (id === 'memda-session-scroll-session') return root;
      return null;
    },
    addEventListener() {},
  };
  const sandbox = {
    window: { addEventListener() {} },
    document,
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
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
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/core/frame-slot.js'), 'utf8') + '\n' + code, sandbox); // frame-slot.js loads before memda-session.js in index.html
  state.sessions.set('scroll-session', {
    id: 'scroll-session',
    meta: { type: 'memda' },
    container: root,
  });
  return { WS: sandbox.window.MemdaSession, state };
}

function makeScrollDom() {
  let scrollTop = 300;
  let nodeTop = 50;
  const anchorNode = {
    dataset: { memdaHistoryIdentity: 'message-42' },
    getBoundingClientRect() { return { top: nodeTop, bottom: nodeTop + 40 }; },
  };
  const area = {
    scrollHeight: 2_000,
    clientHeight: 500,
    isConnected: true,
    get scrollTop() { return scrollTop; },
    set scrollTop(value) {
      scrollTop = Math.max(0, Math.min(Number(value) || 0, this.scrollHeight - this.clientHeight));
    },
    getBoundingClientRect() { return { top: 0, bottom: 500 }; },
    querySelectorAll(selector) {
      return selector === '[data-memda-history-identity]' ? [anchorNode] : [];
    },
    querySelector() { return null; },
  };
  const root = {
    classList: { contains: (name) => name === 'active' },
    querySelector() { return null; },
  };
  return {
    area,
    root,
    setNodeTop(value) { nodeTop = value; },
  };
}

test('activating a scrolled-up Memda session no longer forces it to bottom', () => {
  const dom = makeScrollDom();
  const { WS } = loadMemdaSession(dom.area, dom.root);

  WS.activateSession('scroll-session');

  assert.equal(dom.area.scrollTop, 300);
});

test('session return restores the remembered identity and offset anchor', () => {
  const dom = makeScrollDom();
  const { WS } = loadMemdaSession(dom.area, dom.root);
  assert.equal(typeof WS._captureSessionScrollForTest, 'function');

  const remembered = WS._captureSessionScrollForTest('scroll-session', dom.area);
  assert.equal(remembered.anchor.identity, 'message-42');
  assert.equal(remembered.anchor.offsetTop, 50);

  dom.area.scrollTop = 0;
  dom.setNodeTop(250);
  WS.activateSession('scroll-session');

  assert.equal(dom.area.scrollTop, 200, 'same message returns to the same 50px viewport offset');
});

test('a session remembered at bottom follows the new bottom on return', () => {
  const dom = makeScrollDom();
  const { WS } = loadMemdaSession(dom.area, dom.root);
  assert.equal(typeof WS._captureSessionScrollForTest, 'function');

  dom.area.scrollTop = 1_500;
  const remembered = WS._captureSessionScrollForTest('scroll-session', dom.area);
  assert.equal(remembered.near, true);

  dom.area.scrollHeight = 2_600;
  dom.area.scrollTop = 0;
  WS.activateSession('scroll-session');

  assert.equal(dom.area.scrollTop, 2_100);
});
