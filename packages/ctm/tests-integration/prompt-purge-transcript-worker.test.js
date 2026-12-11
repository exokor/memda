'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTranscriptPurgeWorker } = require('../lib/prompt-purge-transcript-client');

test('transcript purge worker omits exact lineage and verifies absence off-thread', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-worker-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, [
    JSON.stringify({ uuid: 'keep', role: 'user', content: 'same' }),
    JSON.stringify({ uuid: 'remove', role: 'user', content: 'same' }),
    JSON.stringify({ uuid: 'dependent', role: 'assistant', parentUuid: 'remove', content: 'answer' }),
    '',
  ].join('\n'), { mode: 0o600 });
  const items = [{ filePath, sourceMessageIds: ['remove'] }];
  const purged = await runTranscriptPurgeWorker('purge', items);
  assert.equal(purged[0].omitted, 2);
  const verified = await runTranscriptPurgeWorker('verify', items);
  assert.equal(verified[0].absent, true);
  assert.match(fs.readFileSync(filePath, 'utf8'), /"uuid":"keep"/);
  assert.doesNotMatch(fs.readFileSync(filePath, 'utf8'), /remove|dependent/);
  fs.rmSync(dir, { recursive: true, force: true });
});
