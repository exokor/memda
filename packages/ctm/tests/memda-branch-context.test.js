'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { projectMemdaBranchMessages, projectMemdaForkSeedMessages } = require('../lib/memda-ctm-history');

test('server fallback context follows only the requested ancestor path', () => {
  const history = [
    { uuid: 'u1', parentUuid: null, role: 'user', content: 'root' },
    { uuid: 'a1', parentUuid: 'u1', role: 'assistant', content: 'root answer' },
    { uuid: 'u-old', parentUuid: 'a1', role: 'user', content: 'sibling secret' },
    { uuid: 'a-old', parentUuid: 'u-old', role: 'assistant', content: 'sibling answer' },
    { uuid: 'u-active', parentUuid: 'a1', role: 'user', content: 'active request' },
    { uuid: 'a-active', parentUuid: 'u-active', role: 'assistant', content: 'active answer' },
  ];
  const projected = projectMemdaBranchMessages(history, { parentUuid: 'a-active' });
  assert.deepEqual(projected.map((message) => message.uuid), ['u1', 'a1', 'u-active', 'a-active']);
  assert.doesNotMatch(JSON.stringify(projected), /sibling secret|sibling answer/);
});

test('server fallback context stops safely on a parent cycle', () => {
  const history = [
    { uuid: 'a', parentUuid: 'b', role: 'user', content: 'a' },
    { uuid: 'b', parentUuid: 'a', role: 'assistant', content: 'b' },
  ];
  const projected = projectMemdaBranchMessages(history, { parentUuid: 'b' });
  assert.deepEqual(projected.map((message) => message.uuid), ['a', 'b']);
});

test('fork seed includes the selected turn answer but excludes later turns and sibling branches', () => {
  const history = [
    { uuid: 'u1', parentUuid: null, role: 'user', content: 'root' },
    { uuid: 'a1', parentUuid: 'u1', role: 'assistant', content: 'root answer' },
    { uuid: 'u-old', parentUuid: 'a1', role: 'user', content: 'old branch' },
    { uuid: 'a-old', parentUuid: 'u-old', role: 'assistant', content: 'old answer' },
    { uuid: 'u-selected', parentUuid: 'a1', role: 'user', content: 'selected prompt' },
    { uuid: 'a-selected', parentUuid: 'u-selected', role: 'assistant', content: 'selected answer' },
    { uuid: 'u-later', parentUuid: 'a-selected', role: 'user', content: 'later prompt' },
    { uuid: 'a-later', parentUuid: 'u-later', role: 'assistant', content: 'later answer' },
  ];
  const projected = projectMemdaForkSeedMessages(history, { sourceMessageId: 'u-selected' });
  assert.deepEqual(projected.map((message) => message.uuid), ['u1', 'a1', 'u-selected', 'a-selected']);
});
