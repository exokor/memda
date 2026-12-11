'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { readStorageEnv, describeStorageBoot } = require('@memda/shared/storage');

test('Memda Postgres shadow remains an explicit opt-in', () => {
  const config = readStorageEnv('MEMDA', {});

  assert.equal(config.backend, 'sqlite');
  assert.equal(config.pgUrl, null);
  assert.equal(config.wildcardBlocked, false);
  assert.match(describeStorageBoot('MEMDA', config, { opsCount: 10, allowedCount: 0 }), /backend=sqlite/);
});

test('Memda reports an explicitly configured Postgres shadow scope without enabling it by default', () => {
  const config = readStorageEnv('MEMDA', {
    MEMDA_DB_BACKEND: 'shadow-pg',
    MEMDA_DB_PG_URL: 'postgres://example.invalid/memda',
    MEMDA_DB_SHADOW_OPS: 'getKv,setKv',
  });

  assert.equal(config.backend, 'shadow-pg');
  assert.equal(config.pgUrl, 'postgres://example.invalid/memda');
  assert.deepEqual(config.allow, ['getKv', 'setKv']);
  assert.match(describeStorageBoot('MEMDA', config, { opsCount: 10, allowedCount: 2 }), /shadow-scope=2\/10 ops/);
});

test('Memda brain refuses a primary DB path from a dev CTM process', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-primary-guard-'));
  const brainPath = path.resolve(__dirname, '..', 'brain.js');
  const primaryDb = path.join(home, '.memda', 'data', 'memda-brain.db');
  try {
    const child = spawnSync(process.execPath, ['-e', `
      const brain = require(${JSON.stringify(brainPath)});
      brain.initDb(${JSON.stringify(primaryDb)});
    `], {
      env: {
        ...process.env,
        HOME: home,
        DEV_CTM_PORT: '4999',
        MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
      },
      encoding: 'utf8',
    });
    assert.notEqual(child.status, 0);
    assert.match(`${child.stdout}\n${child.stderr}`, /MEMDA_PRIMARY_DB_REFUSED_IN_DEV/);
    assert.equal(fs.existsSync(path.dirname(primaryDb)), false, 'guard runs before creating primary directories');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// `~/.memda/live-data` is where the real primary's brain DB actually
// lives in production (MEMDA_DATA_DIR points there) - it was missing from
// the guard's primaryDirs entirely, so a dev/worktree instance whose data
// dir resolved into live-data could open the LIVE brain DB by accident.
test('Memda brain refuses a ~/.memda/live-data DB path from a dev CTM process, with a clear override message', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-data-guard-'));
  const brainPath = path.resolve(__dirname, '..', 'brain.js');
  const liveDataDb = path.join(home, '.memda', 'live-data', 'memda-brain.db');
  try {
    const child = spawnSync(process.execPath, ['-e', `
      const brain = require(${JSON.stringify(brainPath)});
      brain.initDb(${JSON.stringify(liveDataDb)});
    `], {
      env: {
        ...process.env,
        HOME: home,
        DEV_CTM_PORT: '4999',
        MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
      },
      encoding: 'utf8',
    });
    const output = `${child.stdout}\n${child.stderr}`;
    assert.notEqual(child.status, 0);
    assert.match(output, /MEMDA_PRIMARY_DB_REFUSED_IN_DEV/);
    assert.match(output, /live-data/);
    // The error message must tell the operator what to set to proceed intentionally.
    assert.match(output, /CTM_ALLOW_PRIMARY_DB=1/);
    assert.equal(fs.existsSync(path.dirname(liveDataDb)), false, 'guard runs before creating live-data directories');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Memda brain allows a ~/.memda/live-data DB path when CTM_ALLOW_PRIMARY_DB=1 is set explicitly', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-data-allowed-'));
  const brainPath = path.resolve(__dirname, '..', 'brain.js');
  const liveDataDb = path.join(home, '.memda', 'live-data', 'memda-brain.db');
  try {
    const child = spawnSync(process.execPath, ['-e', `
      const brain = require(${JSON.stringify(brainPath)});
      brain.initDb(${JSON.stringify(liveDataDb)});
      brain.closeDb();
      console.log('INIT_OK');
    `], {
      env: {
        ...process.env,
        HOME: home,
        DEV_CTM_PORT: '4999',
        MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
        CTM_ALLOW_PRIMARY_DB: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /INIT_OK/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
