'use strict';

// CTM instance identity uses ONE hostname source.
//
// server.js stamps identity with `hostname: os.hostname()` (lib/server-config.js HOSTNAME);
// db.js accessors (getCurrentHostedInstanceIdStrict / getHostedIdentityState / ...) used to
// feed `process.env.HOSTNAME || os.hostname()`. When the env var differed from os.hostname(),
// whichever caller ran first in a boot decided the live fingerprint, and a boot whose first
// caller was the db.js path saw the server-stamped file as foreign -> clone mint for the whole
// process. These tests pin: both shapes agree, and a file stamped under the
// old env-first formula migrates in place instead of minting.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const { cloneDb, restartClonedDb } = require('../tests/helpers/temp-db');
const { computeHostFingerprint, readIdentityFile } = require('@memda/shared/host-identity');

const ENV_HOST = 'env-host-not-os';
const PORT = '4391';

// One cloned data dir per case. The DB is opened (cloneDb) and CTM_DATA_DIR pointed at the
// clone parent in before(); restartClonedDb() simulates a reboot of the SAME data dir, so the
// instance-id.json file and the core instance_identity row both survive into boot 2.
function clonedDataDir(prefix) {
  const ctx = { dir: '', dbPath: '' };
  let priorDataDir;
  before(() => {
    priorDataDir = process.env.CTM_DATA_DIR;
    ctx.dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    ctx.dbPath = path.join(ctx.dir, 'task-manager.db');
    process.env.CTM_DATA_DIR = ctx.dir;
    cloneDb(ctx.dir, { dbModule });
  });
  after(() => {
    try { dbModule.closeDb(); } catch { /* expected: closing an already-closed handle during teardown */ }
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  });
  return ctx;
}

function writeIdentityFixture(dir, instanceId, fingerprint) {
  fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({
    instanceId,
    createdAt: new Date().toISOString(),
    hostFingerprint: fingerprint,
    source: 'generated',
  }));
}

describe('instance identity hostname source', () => {
  const saved = {};

  before(() => {
    for (const key of ['HOSTNAME', 'CTM_PORT', 'CTM_INSTANCE_ID', 'CTM_INSTANCE_TAG']) {
      saved[key] = process.env[key];
    }
    process.env.HOSTNAME = ENV_HOST;
    process.env.CTM_PORT = PORT;
    delete process.env.CTM_INSTANCE_ID;
    delete process.env.CTM_INSTANCE_TAG;
  });

  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('precondition: env HOSTNAME differs from os.hostname()', () => {
    assert.notEqual(os.hostname(), ENV_HOST);
  });

  describe('the cloned-data-dir case', () => {
    const ctx = clonedDataDir('ctm-identity-hostname-a-');

    it('server.js-shape stamp then db.js-shape first caller -> same id, no clone', () => {
      assert.equal(readIdentityFile(ctx.dir), null, 'fresh clone must not carry an identity file');

      // Boot 1: server.js shape.
      const boot1 = dbModule.getOrCreateInstanceIdentity({ hostname: os.hostname(), port: PORT });
      assert.ok(boot1.instance_id);
      assert.equal(dbModule.getHostedIdentityState().cloneDetected, false);

      // Boot 2 (same data dir): db.js shape runs first.
      restartClonedDb(dbModule, ctx.dbPath);
      const strictId = dbModule.getCurrentHostedInstanceIdStrict();
      const state = dbModule.getHostedIdentityState();
      assert.equal(state.cloneDetected, false, `unexpected clone mint: ${state.cloneReason}`);
      assert.equal(strictId, boot1.instance_id);
      assert.equal(state.instanceId, boot1.instance_id);
    });
  });

  describe('env-stamped live fingerprint', () => {
    const ctx = clonedDataDir('ctm-identity-hostname-b-');

    it('file + row stamped under the old env-hostname formula migrate in place', () => {
      const envFingerprint = computeHostFingerprint({ hostname: ENV_HOST, port: PORT, dbPath: ctx.dir });

      // Boot 1 under the OLD formula: the db.js-shape first caller fingerprinted with the
      // env hostname. Reproduce that stamp exactly (file + DB row agree on id and fingerprint).
      const boot1 = dbModule.getOrCreateInstanceIdentity({ hostname: ENV_HOST, port: PORT });
      assert.equal(boot1.host_fingerprint, envFingerprint, 'boot 1 must carry the env-hostname fingerprint');
      assert.equal(readIdentityFile(ctx.dir).hostFingerprint, envFingerprint);

      // Boot 2 under the new code, server.js shape (the live fingerprint is now os.hostname()).
      restartClonedDb(dbModule, ctx.dbPath);
      const boot2 = dbModule.getOrCreateInstanceIdentity({ hostname: os.hostname(), port: PORT });
      const state = dbModule.getHostedIdentityState();
      assert.equal(state.cloneDetected, false, `unexpected clone mint: ${state.cloneReason}`);
      assert.equal(boot2.instance_id, boot1.instance_id);
      const liveFingerprint = computeHostFingerprint({ hostname: os.hostname(), port: PORT, dbPath: ctx.dir });
      assert.equal(readIdentityFile(ctx.dir).hostFingerprint, liveFingerprint, 'file restamped in place to the live fingerprint');
    });
  });

  describe('legacy per-file env fingerprint', () => {
    const ctx = clonedDataDir('ctm-identity-hostname-b2-');

    it('a pre-domain-split env-hostname file fingerprint is accepted', () => {
      const legacyFingerprint = computeHostFingerprint({ hostname: ENV_HOST, port: PORT, dbPath: ctx.dbPath });
      assert.notEqual(legacyFingerprint, computeHostFingerprint({ hostname: ENV_HOST, port: PORT, dbPath: ctx.dir }));
      writeIdentityFixture(ctx.dir, 'ctm-legacy-env-stamped', legacyFingerprint);

      const legacyId = dbModule.getCurrentHostedInstanceIdStrict();
      const state = dbModule.getHostedIdentityState();
      assert.equal(state.cloneDetected, false, `unexpected clone mint: ${state.cloneReason}`);
      assert.equal(legacyId, 'ctm-legacy-env-stamped');
    });
  });

  describe('foreign host guard', () => {
    const ctx = clonedDataDir('ctm-identity-hostname-c-');

    it('a genuinely different host fingerprint still triggers clone detection', () => {
      writeIdentityFixture(ctx.dir, 'ctm-other-machine',
        computeHostFingerprint({ hostname: 'some-other-machine', port: PORT, dbPath: ctx.dir }));
      const id = dbModule.getCurrentHostedInstanceIdStrict();
      assert.equal(dbModule.getHostedIdentityState().cloneDetected, true);
      assert.notEqual(id, 'ctm-other-machine');
    });
  });
});
