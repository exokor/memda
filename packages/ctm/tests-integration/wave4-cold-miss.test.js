'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { findCodexSessionFiles, _resetCodexRolloutIndexForTests } = require('../lib/session-history');

test('Wave 4 unindexed Codex cold miss returns without recursively scanning the filesystem', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wave4-cold-miss-'));
  const threadId = '5e553f69-5e55-7923-8c53-4dc24aefb203';
  const originalReaddirSync = fs.readdirSync;
  try {
    _resetCodexRolloutIndexForTests();
    fs.readdirSync = () => { throw new Error('cold miss must not synchronously scan'); };
    const files = findCodexSessionFiles(threadId, root, root, { indexOnly: true });
    assert.deepEqual(files, [], 'an unindexed cold miss must remain typed/empty until async indexing completes');
  } finally {
    fs.readdirSync = originalReaddirSync;
    _resetCodexRolloutIndexForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
