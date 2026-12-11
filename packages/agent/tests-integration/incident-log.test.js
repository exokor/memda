'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IncidentLog } = require('../lib/incident-log');

test('incident log writes generation-scoped JSON asynchronously and rotates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-incidents-'));
  const logger = new IncidentLog({
    directory: dir,
    generation: 'boot-test',
    role: 'test-primary',
    revision: 'abc123',
    dbPath: '/tmp/brain.db',
    maxBytes: 1024,
    maxFiles: 3,
  });
  try {
    for (let id = 1; id <= 30; id += 1) {
      assert.equal(logger.record({ id: `boot-test:${id}`, classification: 'main_cpu', detail: 'x'.repeat(100) }), true);
    }
    const status = await logger.close();
    assert.equal(status.written, 30);
    assert.ok(status.rotations > 0);
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.jsonl') || file.includes('.jsonl.'));
    assert.ok(files.length >= 2);
    const records = files.flatMap((file) => fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
    assert.ok(records.length > 0);
    assert.ok(records.every((record) => record.generation === 'boot-test' && record.role === 'test-primary'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
