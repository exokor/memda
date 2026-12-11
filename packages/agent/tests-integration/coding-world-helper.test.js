'use strict';

const assert = require('node:assert/strict');
const child_process = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { pristineWorld, cloneWorld, fakeProvider } = require('../tests/helpers/coding-world');

test('cloneWorld: two clones are independent git repos', () => {
  const a = cloneWorld({ files: { 'README.md': '# fixture\n' } });
  const b = cloneWorld({ files: { 'README.md': '# fixture\n' } });
  try {
    fs.writeFileSync(path.join(a.dir, 'README.md'), '# changed in A\n');
    const statusA = child_process.execFileSync('git', ['status', '--porcelain'], { cwd: a.dir, encoding: 'utf8', env: sanitizedGitEnv() });
    const statusB = child_process.execFileSync('git', ['status', '--porcelain'], { cwd: b.dir, encoding: 'utf8', env: sanitizedGitEnv() });
    assert.notEqual(statusA, statusB, 'expected the two clones to diverge after writing to only one');
    assert.match(statusA, /README\.md/, 'clone A must show the modified file as dirty');
    assert.equal(statusB.trim(), '', 'clone B must remain clean');
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('cloneWorld spawns zero processes once the pristine world exists', () => {
  // Warm the pristine cache OUTSIDE the assertion window -- pristineWorld()'s
  // git init/config/add/commit sequence is the expected (one-time) spawn cost;
  // this test only asserts cloneWorld() itself adds none on top of that.
  pristineWorld({ files: { 'README.md': '# fixture\n' } });

  const execFileSyncCalls = [];
  const spawnSyncCalls = [];
  const execFileSyncMock = test.mock.method(child_process, 'execFileSync', (...args) => {
    execFileSyncCalls.push(args);
    return execFileSyncCalls.length; // never actually invoked in this test's expected path
  });
  const spawnSyncMock = test.mock.method(child_process, 'spawnSync', (...args) => {
    spawnSyncCalls.push(args);
    return { status: 0 };
  });

  let clone;
  try {
    clone = cloneWorld({ files: { 'README.md': '# fixture\n' }, dirty: { 'scratch.txt': 'dirty\n' } });
    assert.equal(execFileSyncMock.mock.calls.length, 0, 'cloneWorld() must not spawn execFileSync');
    assert.equal(spawnSyncMock.mock.calls.length, 0, 'cloneWorld() must not spawn spawnSync');
    assert.equal(fs.readFileSync(path.join(clone.dir, 'scratch.txt'), 'utf8'), 'dirty\n');
  } finally {
    execFileSyncMock.mock.restore();
    spawnSyncMock.mock.restore();
    if (clone) clone.cleanup();
  }
});

test('fakeProvider returns the hand-rolled fake-provider response shape and records calls', async () => {
  const provider = fakeProvider([
    { content: 'looking', toolCalls: [{ id: 't1', name: 'read_file', input: { file_path: 'README.md' } }], stopReason: 'tool_use' },
    { content: 'DONE', toolCalls: [], stopReason: 'end_turn' },
  ]);

  const first = await provider.chat({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(first.content, 'looking');
  assert.deepEqual(first.toolCalls, [{ id: 't1', name: 'read_file', input: { file_path: 'README.md' } }]);
  assert.equal(first.stopReason, 'tool_use');
  assert.equal(first.provider, 'fake-provider');
  assert.equal(first.model, 'fake-model');

  const second = await provider.chat({ messages: [] });
  assert.equal(second.content, 'DONE');
  assert.equal(second.stopReason, 'end_turn');

  // Repeats the last turn once the array is exhausted.
  const third = await provider.chat({ messages: [] });
  assert.equal(third.content, 'DONE');

  assert.equal(provider.calls.length, 3);
});

function worldListing(dir) {
  const git = (args) => child_process.execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: sanitizedGitEnv() });
  return { tracked: git(['ls-files']), untracked: git(['ls-files', '--others', '--exclude-standard']) };
}

test('cloneWorld({ nested: [] }) produces the same tree as cloneWorld()', () => {
  const plain = cloneWorld();
  const empty = cloneWorld({ nested: [] });
  try {
    assert.deepEqual(worldListing(empty.dir), worldListing(plain.dir));
  } finally {
    plain.cleanup();
    empty.cleanup();
  }
});

test('cloneWorld({ nested }) creates a committed nested repository seen as an untracked directory', () => {
  const clone = cloneWorld({ nested: ['vendor/inner'] });
  try {
    const head = child_process.execFileSync('git', ['-C', path.join(clone.dir, 'vendor/inner'), 'rev-parse', 'HEAD'],
      { encoding: 'utf8', env: sanitizedGitEnv() }).trim();
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.ok(worldListing(clone.dir).untracked.split('\n').includes('vendor/inner/'));
  } finally {
    clone.cleanup();
  }
});
