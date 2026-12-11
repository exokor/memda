'use strict';

// statSessionFilesInlineAsync
// replaces a synchronous per-file fs.statSync loop server.js used inside
// _loadConversationTimelineProjection's read-pool-unavailable degrade path (one of the census's
// named "readFileSync/existsSync inside apiSessionStandup's materialization" residues). Extracted
// to lib/ so it's testable without booting the server.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { statSessionFilesInlineAsync } = require('../lib/session-timeline-fallback-stat');

test('statSessionFilesInlineAsync: an existing file reports exists/size/mtimeMs from fs.promises.stat', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stat-fallback-'));
  try {
    const filePath = path.join(tmp, 'a.jsonl');
    fs.writeFileSync(filePath, 'hello');
    const stats = await statSessionFilesInlineAsync([filePath]);
    const entry = stats.get(filePath);
    assert.equal(entry.exists, true);
    assert.equal(entry.size, 5);
    assert.equal(typeof entry.mtimeMs, 'number');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('statSessionFilesInlineAsync: a missing file reports exists:false, size:0, mtimeMs:0 (never throws)', async () => {
  const stats = await statSessionFilesInlineAsync(['/definitely/does/not/exist.jsonl']);
  assert.deepEqual(stats.get('/definitely/does/not/exist.jsonl'), {
    path: '/definitely/does/not/exist.jsonl', exists: false, size: 0, mtimeMs: 0,
  });
});

test('statSessionFilesInlineAsync: an empty list resolves to an empty map', async () => {
  const stats = await statSessionFilesInlineAsync([]);
  assert.equal(stats.size, 0);
});

test('statSessionFilesInlineAsync: results map key order matches input for a mixed batch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stat-fallback-'));
  try {
    const present = path.join(tmp, 'present.jsonl');
    const missing = path.join(tmp, 'missing.jsonl');
    fs.writeFileSync(present, 'x');
    const stats = await statSessionFilesInlineAsync([present, missing]);
    assert.equal(stats.size, 2);
    assert.equal(stats.get(present).exists, true);
    assert.equal(stats.get(missing).exists, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
