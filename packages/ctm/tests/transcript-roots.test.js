'use strict';

// classifyTranscriptRoot names whether a
// configured transcript root resolves to a Dropbox/CloudStorage-backed real path.

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyTranscriptRoot } = require('../lib/transcript-roots');

const HOME = '/Users/example-fixture';

test('classifyTranscriptRoot: real path under Dropbox is classified cloud/dropbox', async () => {
  const configuredPath = '/Users/example-fixture/.codex/sessions';
  const result = await classifyTranscriptRoot(configuredPath, {
    home: HOME,
    realpath: async (p) => {
      assert.equal(p, configuredPath);
      return '/Users/example-fixture/Dropbox/work/codex/sessions';
    },
  });
  assert.deepEqual(result, {
    configuredPath,
    realPath: '/Users/example-fixture/Dropbox/work/codex/sessions',
    cloud: true,
    provider: 'dropbox',
  });
});

test('classifyTranscriptRoot: real path under Library/CloudStorage is classified cloud/cloudstorage', async () => {
  const configuredPath = '/Users/example-fixture/.claude/projects';
  const result = await classifyTranscriptRoot(configuredPath, {
    home: HOME,
    realpath: async () => '/Users/example-fixture/Library/CloudStorage/GoogleDrive-fixture/claude/projects',
  });
  assert.equal(result.cloud, true);
  assert.equal(result.provider, 'cloudstorage');
});

test('classifyTranscriptRoot: local real path is classified not-cloud', async () => {
  const configuredPath = '/Users/example-fixture/.codex/sessions';
  const result = await classifyTranscriptRoot(configuredPath, {
    home: HOME,
    realpath: async () => '/Users/example-fixture/.codex/sessions',
  });
  assert.equal(result.cloud, false);
  assert.equal(result.provider, '');
});

test('classifyTranscriptRoot: a realpath failure (missing dir) returns a non-cloud, empty-realPath result', async () => {
  const configuredPath = '/Users/example-fixture/.codex/sessions';
  const result = await classifyTranscriptRoot(configuredPath, {
    home: HOME,
    realpath: async () => { throw new Error('ENOENT'); },
  });
  assert.deepEqual(result, { configuredPath, realPath: '', cloud: false, provider: '' });
});
