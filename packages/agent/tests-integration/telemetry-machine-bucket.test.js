'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function loadTelemetry(dataDir) {
  process.env.MEMDA_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../telemetry')];
  return require('../telemetry');
}

test('machine bucket persists across install id churn under the same data parent', () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldMachinePath = process.env.MEMDA_MACHINE_ID_PATH;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-machine-bucket-'));

  try {
    delete process.env.MEMDA_MACHINE_ID_PATH;
    const first = loadTelemetry(path.join(tempRoot, 'data-a'));
    const firstBucket = first.getMachineBucket();
    const machineIdPath = path.join(tempRoot, '.machine-id');
    assert.equal(fs.existsSync(machineIdPath), true);

    fs.rmSync(path.join(tempRoot, 'data-a'), { recursive: true, force: true });
    const second = loadTelemetry(path.join(tempRoot, 'data-b'));
    const secondBucket = second.getMachineBucket();

    assert.match(firstBucket, /^[a-f0-9]{16}$/);
    assert.equal(secondBucket, firstBucket);
  } finally {
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldMachinePath === undefined) delete process.env.MEMDA_MACHINE_ID_PATH;
    else process.env.MEMDA_MACHINE_ID_PATH = oldMachinePath;
    delete require.cache[require.resolve('../telemetry')];
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});

test('telemetry user identity hashes owner name and gates raw owner name behind opt-in', async () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldOwnerName = process.env.MEMDA_OWNER_NAME;
  const oldIncludeOwner = process.env.MEMDA_TELEMETRY_INCLUDE_OWNER_NAME;
  const oldTelemetry = process.env.MEMDA_TELEMETRY;
  const oldTelemetryUrl = process.env.MEMDA_TELEMETRY_URL;
  const oldFetch = global.fetch;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-user-'));

  try {
    process.env.MEMDA_DATA_DIR = tempRoot;
    process.env.MEMDA_OWNER_NAME = 'Test User';
    delete process.env.MEMDA_TELEMETRY_INCLUDE_OWNER_NAME;
    process.env.MEMDA_TELEMETRY = '1'; // telemetry is opt-in
    process.env.MEMDA_TELEMETRY_URL = 'http://127.0.0.1/telemetry-user-test';

    const telemetry = loadTelemetry(tempRoot);
    const expectedHash = crypto.createHash('sha256').update('test user').digest('hex').slice(0, 16);
    assert.deepEqual(telemetry.getTelemetryUser(), { owner_name_hash: expectedHash });

    let payload = null;
    global.fetch = async (_url, opts) => {
      payload = JSON.parse(opts.body);
      return { ok: true };
    };
    telemetry.track('unit_test_event', {});
    await telemetry.flush();
    assert.equal(payload.user.owner_name_hash, expectedHash);
    assert.equal(payload.user.owner_name, undefined);

    process.env.MEMDA_TELEMETRY_INCLUDE_OWNER_NAME = '1';
    assert.deepEqual(telemetry.getTelemetryUser(), { owner_name_hash: expectedHash, owner_name: 'Test User' });
  } finally {
    global.fetch = oldFetch;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldOwnerName === undefined) delete process.env.MEMDA_OWNER_NAME;
    else process.env.MEMDA_OWNER_NAME = oldOwnerName;
    if (oldIncludeOwner === undefined) delete process.env.MEMDA_TELEMETRY_INCLUDE_OWNER_NAME;
    else process.env.MEMDA_TELEMETRY_INCLUDE_OWNER_NAME = oldIncludeOwner;
    if (oldTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = oldTelemetry;
    if (oldTelemetryUrl === undefined) delete process.env.MEMDA_TELEMETRY_URL;
    else process.env.MEMDA_TELEMETRY_URL = oldTelemetryUrl;
    delete require.cache[require.resolve('../telemetry')];
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});
