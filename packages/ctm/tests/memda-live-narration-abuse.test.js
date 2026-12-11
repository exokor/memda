'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const StreamGuards = require('../public/js/stream-guards');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');
const runtimeHelpers = require('../public/js/memda-session-runtime-helpers');

function load() {
  const noop = new Proxy(function() {}, { get: () => noop, apply: () => noop });
  const sandbox = { window: { StreamGuards }, document: new Proxy({}, { get: () => noop }), navigator: {}, localStorage: { getItem: () => null, setItem: () => {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, send() {}, state: { sessions: new Map() }, escHtml: String, DOMPurify: { sanitize: String }, console };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8'), sandbox);
  return sandbox.window.MemdaSession;
}

test('500 narration deltas coalesce into one bubble and preserve mid-word whitespace', () => {
  const api = load();
  const assistant = { toolCalls: [] };
  for (let i = 0; i < 500; i++) api._appendLiveNarrationDeltaForTest(assistant, { messageId: 'm1', text: i ? ' word' : 'First' });
  assert.equal(assistant.liveNarration.messageId, 'm1');
  assert.equal(assistant.liveNarrations.length, 1);
  assert.equal((assistant.liveNarration.text.match(/ word/g) || []).length, 499);
  assert.equal(assistant.segments, undefined);
});

test('distinct provider message ids retain distinct live bubbles', () => {
  const api = load();
  const assistant = { toolCalls: [] };
  api._appendLiveNarrationDeltaForTest(assistant, { messageId: 'm1', text: 'First.' });
  api._appendLiveNarrationDeltaForTest(assistant, { messageId: 'm2', text: 'Second.' });
  assert.deepEqual(Array.from(assistant.liveNarrations, (item) => item.text), ['First.', 'Second.']);
});

test('durable narration replaces the matching live bubble by message id', () => {
  const api = load();
  const assistant = { liveNarration: { messageId: 'm1', text: 'partial' } };
  assert.equal(api._reconcileLiveNarrationForTest(assistant, [{ content: 'complete', metadata: { source: 'memda-text-part', messageId: 'm1' } }]), true);
  assert.equal(assistant.liveNarration, null);
});

// 500 reasoning
// deltas across 3 sections must settle into exactly 3 '.memda-reasoning-block'
// nodes, and renderThinkingBlocks's cache must keep every refresh that only
// APPENDS to the currently-open section from re-rendering the two finished
// ones — this is the real production function from
// memda-session-runtime-helpers.js (required directly, not via the vm/document
// Proxy `load()` harness above, since that harness's `document` is a no-op
// Proxy unsuited to counting real DOM nodes; see this file's header note on
// "No jsdom dependency in this project").
test('500 reasoning deltas across 3 sections settle into 3 blocks; a delta that only appends to the open section does not re-render the finished ones', () => {
  function makeNode(tag) {
    return {
      tagName: tag, className: '', textContent: '', open: false, children: [],
      appendChild(node) { this.children.push(node); return node; },
      get childNodes() { return this.children; },
      classList: { add() {} },
    };
  }
  const priorDocument = global.document;
  global.document = {
    createElement: makeNode,
    createDocumentFragment() {
      return { children: [], appendChild(node) { this.children.push(node); return node; }, get childNodes() { return this.children; } };
    },
    createTextNode(text) { return { nodeType: 3, textContent: text }; },
  };
  try {
    let renderCalls = 0;
    const renderBody = (text) => { renderCalls += 1; return { classList: { add() {} }, text }; };
    const cache = {};
    let lastFragment = null;
    let refreshesThatAppendedToLast = 0;
    // Realistic streaming order: section 0 finalizes, then section 1 finalizes,
    // then section 2 (the "last"/currently-open one) receives the remaining
    // deltas, each one appending to its own text — matching how reasoning
    // segments actually arrive (in order, one section open at a time).
    runtimeHelpers.renderThinkingBlocks([{ kind: 'reasoning', sectionId: 's0', text: 'section zero, done' }], { expanded: true, cache, renderBody });
    runtimeHelpers.renderThinkingBlocks(
      [{ kind: 'reasoning', sectionId: 's0', text: 'section zero, done' }, { kind: 'reasoning', sectionId: 's1', text: 'section one, done' }],
      { expanded: true, cache, renderBody },
    );
    let s2Text = '';
    for (let i = 0; i < 498; i++) {
      s2Text += ' word';
      if (i > 0) refreshesThatAppendedToLast += 1;
      lastFragment = runtimeHelpers.renderThinkingBlocks([
        { kind: 'reasoning', sectionId: 's0', text: 'section zero, done' },
        { kind: 'reasoning', sectionId: 's1', text: 'section one, done' },
        { kind: 'reasoning', sectionId: 's2', text: s2Text },
      ], { expanded: true, cache, renderBody });
    }
    assert.equal(lastFragment.childNodes.length, 3, '500 deltas across 3 sections settle into 3 blocks');
    assert.ok(renderCalls <= 3 + refreshesThatAppendedToLast,
      `renderBody must not be called more than once per settled section plus once per refresh that grew the open section (calls=${renderCalls}, bound=${3 + refreshesThatAppendedToLast})`);
  } finally {
    global.document = priorDocument;
  }
});
