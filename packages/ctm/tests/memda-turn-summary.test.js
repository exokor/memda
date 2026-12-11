'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function load(classifyMessage) {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noop = new Proxy(function () {}, { get: () => noop, apply: () => noop });
  const sandbox = {
    window: { MR: { classifyMessage: classifyMessage || (() => 'normal') } }, document: new Proxy({}, { get: () => noop }), navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => true, state: { sessions: new Map() }, escHtml: String,
    DOMPurify: { sanitize: String }, console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(source, sandbox);
  return sandbox.window.MemdaSession;
}

test('turn summary counts unique tool ids, every id-less call, final answers, and notes', () => {
  const api = load();
  const responses = [
    { message: { role: 'assistant', content: 'note', metadata: { partial: true }, toolCalls: [{ id: 't1', name: 'read_file' }, { id: 't2', name: 'run_shell' }, { name: 'idless-a' }] } },
    { message: { role: 'assistant', content: 'answer', toolCalls: [{ toolCallId: 't1', name: 'read_file' }, { id: 't2', name: 'run_shell' }, { name: 'idless-b' }] } },
  ];
  assert.equal(api._uniqueTurnStepCountForTest(responses), 4);
  assert.equal(api._turnResponseSummaryForTest({ kind: 'prompt', responses }), '1 answer · 4 steps · 1 note');
});

test('partial narration uses the shared classifier for compact and substantive presentation', () => {
  const calls = [];
  const compactApi = load((message, stripped) => {
    calls.push({ message, stripped });
    return 'self-thought';
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(compactApi._partialNarrationPresentationForTest({ content: 'Let me check.', metadata: { partial: true } }))),
    { text: 'Let me check.', compact: true, classification: 'self-thought' },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.metadata.partial, true);
  const fullApi = load(() => 'key');
  assert.equal(fullApi._partialNarrationPresentationForTest({ content: 'A'.repeat(220), metadata: { partial: true } }).compact, false);
});
