'use strict';

const test = require('node:test');
const assert = require('node:assert');

const hooks = require('../context/compaction-hooks');
const compactor = require('../context/compactor');
const diagnostics = require('../plugins/diagnostics');

test.beforeEach(() => {
  hooks._resetForTest();
  diagnostics.clearDiagnostics();
});

// ─── Hook registration + lookup ────────────────────────────────────

test('registerCompactionHook: requires compactor function', () => {
  assert.throws(() => hooks.registerCompactionHook({ toolName: 'foo' }), /compactor/);
});

test('registerCompactionHook: requires toolName', () => {
  assert.throws(() => hooks.registerCompactionHook({ compactor: () => '' }), /toolName/);
});

test('tryCompact: exact toolName match invokes hook', () => {
  hooks.registerCompactionHook({
    toolName: 'foo_tool',
    compactor: (name, str) => `compacted:${str.slice(0, 10)}`,
  });
  const r = hooks.tryCompact('foo_tool', 'this is a long result');
  assert.ok(r);
  assert.match(r.compacted, /^compacted:this is a/);
});

test('tryCompact: regex match invokes hook', () => {
  hooks.registerCompactionHook({
    toolName: /^slack_/,
    compactor: (name) => `slack:${name}`,
  });
  assert.ok(hooks.tryCompact('slack_send', 'x').compacted === 'slack:slack_send');
  assert.ok(hooks.tryCompact('slack_history', 'x').compacted === 'slack:slack_history');
  assert.strictEqual(hooks.tryCompact('other_tool', 'x'), null);
});

test('tryCompact: returns null when no hook matches', () => {
  assert.strictEqual(hooks.tryCompact('unknown_tool', 'data'), null);
});

test('tryCompact: hook returning null defers to next hook', () => {
  hooks.registerCompactionHook({
    toolName: 'shared',
    compactor: () => null,
    priority: 50,
  });
  hooks.registerCompactionHook({
    toolName: 'shared',
    compactor: (n, s) => `second:${s}`,
    priority: 100,
  });
  const r = hooks.tryCompact('shared', 'data');
  assert.strictEqual(r.compacted, 'second:data');
});

test('tryCompact: lower priority runs first', () => {
  hooks.registerCompactionHook({
    toolName: 'p',
    compactor: () => 'high-prio',
    priority: 10,
  });
  hooks.registerCompactionHook({
    toolName: 'p',
    compactor: () => 'low-prio',
    priority: 100,
  });
  const r = hooks.tryCompact('p', 'data');
  assert.strictEqual(r.compacted, 'high-prio');
});

test('tryCompact: hook exception emits diagnostic + skips to next', () => {
  hooks.registerCompactionHook({
    id: 'broken-hook',
    source: 'test-plugin',
    toolName: 'x',
    compactor: () => { throw new Error('boom'); },
    priority: 50,
  });
  hooks.registerCompactionHook({
    toolName: 'x',
    compactor: () => 'fallback',
    priority: 100,
  });
  const r = hooks.tryCompact('x', 'data');
  assert.strictEqual(r.compacted, 'fallback');
  const diags = diagnostics.listDiagnostics({ component: 'compaction-hooks' });
  assert.ok(diags.some((d) => /broken-hook.*boom/.test(d.message)));
});

test('listHooks: returns all registered hooks', () => {
  hooks.registerCompactionHook({ id: 'a', toolName: 't', compactor: () => null });
  hooks.registerCompactionHook({ id: 'b', toolName: 't', compactor: () => null });
  const list = hooks.listHooks();
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list.map((h) => h.id).sort(), ['a', 'b']);
});

test('register returns deregister closure', () => {
  const off = hooks.registerCompactionHook({
    toolName: 'temp',
    compactor: () => 'x',
  });
  assert.strictEqual(hooks.listHooks().length, 1);
  off();
  assert.strictEqual(hooks.listHooks().length, 0);
});

// ─── Integration with compactor.compactToolResult ─────────────────

test('compactor.compactToolResult: plugin hook wins over built-in', () => {
  hooks.registerCompactionHook({
    toolName: 'search_memories',
    compactor: () => '{"memories":[],"count":0,"_compacted":"by-plugin"}',
  });
  const result = compactor.compactToolResult(
    'search_memories',
    '{"memories":[{},{},{},{},{},{},{},{}],"count":8}'
  );
  assert.match(result, /by-plugin/);
});

test('compactor.compactToolResult: built-in heuristics still work when no hook', () => {
  // No hooks registered for 'search_memories' (beforeEach cleared)
  const result = compactor.compactToolResult(
    'search_memories',
    '{"memories":[{"a":1},{"a":2},{"a":3},{"a":4},{"a":5},{"a":6},{"a":7},{"a":8}],"count":8}'
  );
  // Built-in heuristic slices to top 5
  const parsed = JSON.parse(result);
  assert.strictEqual(parsed.memories.length, 5);
  assert.strictEqual(parsed._compacted, true);
});

test('compactor.compactToolResult: think tool still passes through', () => {
  // No hook → built-in returns 'think' verbatim
  const r = compactor.compactToolResult('think', 'thoughts');
  assert.strictEqual(r, 'thoughts');
});
