'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function load(flags = {}) {
  const noop = new Proxy(function() {}, { get: () => noop, apply: () => noop });
  const sandbox = {
    window: flags, document: new Proxy({}, { get: () => noop }), navigator: {}, localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, send() {},
    state: { sessions: new Map() }, escHtml: String, DOMPurify: { sanitize: String }, console,
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8'), sandbox);
  return sandbox.window.MemdaSession;
}

test('legacy twins merge and flat narration provenance suppresses embedded narration', () => {
  const api = load();
  const rows = [
    { message: { role: 'assistant', content: 'Narration', metadata: { source: 'memda-text-part' } } },
    { message: { liveActivity: true, completed: true, toolCalls: [{ id: 't1', name: 'read' }], metadata: { turnSegments: [{ kind: 'narration', text: 'Narration' }, { kind: 'tool', toolCallId: 't1' }] } } },
    { message: { liveActivity: true, completed: true, toolCalls: [{ id: 't1', status: 'done' }, { id: 't2', name: 'write' }], metadata: {} } },
  ];
  const repaired = api._repairMemdaTurnResponsesForRenderForTest(rows);
  assert.equal(repaired.length, 2);
  assert.deepEqual(Array.from(repaired[1].message.metadata.turnSegments, (segment) => segment.kind), ['tool']);
  assert.deepEqual(Array.from(repaired[1].message.toolCalls, (call) => call.id), ['t1', 't2']);
});

test('render repair kill switch is identity-preserving', () => {
  const api = load({ CTM_MEMDA_ACTIVITY_RENDER_DEDUP: false });
  const rows = [{ message: { liveActivity: true, metadata: { turnSegments: [{ kind: 'narration' }] } } }];
  assert.equal(api._repairMemdaTurnResponsesForRenderForTest(rows), rows);
});
