'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const Steps = require('../public/js/turn-step-model');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function load() {
  const noop = new Proxy(function() {}, { get: () => noop, apply: () => noop });
  const sandbox = { window: { CTMTurnSteps: Steps }, document: new Proxy({}, { get: () => noop }), navigator: {}, localStorage: { getItem: () => null, setItem: () => {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, send() {}, state: { sessions: new Map() }, escHtml: String, DOMPurify: { sanitize: String }, console };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8'), sandbox);
  return sandbox.window.MemdaSession;
}

test('completed activity copy reports unique steps, files, and observed duration without generic labels', () => {
  const copy = load()._activityHeaderCopyForTest([
    { id: 't1', name: 'read', startedAt: 1000 },
    { id: 't1', name: 'read', completedAt: 3000 },
    { id: 't2', name: 'write', startedAt: 3500, completedAt: 5000 },
  ], { completed: true, timestamp: 6000, codingSummary: { changedFiles: ['a.js', 'b.js'] } });
  assert.equal(copy, '2 steps · 2 files · 5s');
  assert.doesNotMatch(copy, /Activity|Progress/);
});

test('live activity copy names the current running summary', () => {
  assert.equal(load()._activityHeaderCopyForTest([{ id: 't1', name: 'read_file', status: 'working' }], { summary: 'Reading config' }), '1 step · Running Reading config');
});
