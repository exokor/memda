'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IncidentLog } = require('../lib/incident-log');

test('deduplicates a 10,000-event storm with exact aggregate counts and bounded output', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-incident-dedup-'));
  try {
    const logger = new IncidentLog({
      directory,
      generation: 'dedup-test',
      role: 'test',
      maxBytes: 1024 * 1024,
      maxQueue: 1024,
      dedupeRollupEvery: 100,
    });
    for (let index = 0; index < 10_000; index += 1) {
      logger.recordDeduplicated({
        type: 'http_handler_rejection',
        route_class: 'mcp',
        response_phase: 'before_headers',
        error_code: 'MEMDA_FOREGROUND_CONTRACT',
        private_payload: index === 0 ? 'first-event-only' : `must-not-be-logged-${index}`,
      });
    }
    const statusBeforeClose = logger.getStatus();
    assert.equal(statusBeforeClose.deduplicated.total, 10_000);
    assert.equal(statusBeforeClose.deduplicated.suppressed, 9_999);
    assert.equal(statusBeforeClose.deduplicated.counts[0].count, 10_000);

    const status = await logger.close();
    const files = fs.readdirSync(directory);
    const bytes = files.reduce((sum, file) => sum + fs.statSync(path.join(directory, file)).size, 0);
    const content = files.map((file) => fs.readFileSync(path.join(directory, file), 'utf8')).join('\n');
    assert.ok(status.written <= 101, `wrote ${status.written} records`);
    assert.ok(bytes < 128 * 1024, `deduplicated log used ${bytes} bytes`);
    assert.doesNotMatch(content, /must-not-be-logged-9999/);
    assert.match(content, /"count":10000/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('bounds unique fingerprints including the overflow aggregate', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-incident-fingerprints-'));
  try {
    const logger = new IncidentLog({
      directory,
      generation: 'fingerprint-test',
      role: 'test',
      maxFingerprints: 3,
    });
    for (let index = 0; index < 10; index += 1) {
      logger.recordDeduplicated({ type: `incident-${index}`, error_code: `ERROR_${index}` });
    }
    const status = logger.getStatus();
    assert.equal(status.deduplicated.total, 10);
    assert.equal(status.deduplicated.unique, 3);
    assert.ok(status.deduplicated.counts.some((entry) => entry.fingerprint === 'overflow'));
    assert.equal(status.deduplicated.counts.reduce((sum, entry) => sum + entry.count, 0), 10);
    await logger.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
