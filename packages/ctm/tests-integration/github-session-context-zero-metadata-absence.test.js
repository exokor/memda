// @test-inputs: ../lib/github-session-context.js

'use strict';

// A host
// with no GitHub account metadata file has no GitHub selection to fail closed on, so
// readLaunchInputs answers the "no GitHub here" input (null) before touching machine id, DB or
// world. A configured selection (explicit account id) still takes the fail-closed path, and an
// injected world reader keeps its world -- the file check belongs to the default reader only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createGithubSessionService } = require('../lib/github-session-context');

const SESSION_ID = 'zero-metadata-session-1';
const CANONICAL_ACCOUNT_ID = '5e55b63c-5e55-4613-8de9-b650665dcbeb';

let tmpDir = null;

function emptyService(extra = {}) {
  const calls = { machineId: 0, getSetting: 0, setSetting: 0 };
  const service = createGithubSessionService({
    // A primary host is the only role that reaches the selector logic; test/dev/unknown roles are
    // refused before any read.
    instanceRole: 'primary',
    getMachineId: () => { calls.machineId += 1; return 'm1'; },
    dbModule: {
      getSetting() { calls.getSetting += 1; return null; },
      setSetting() { calls.setSetting += 1; },
    },
    ...extra,
  });
  return { service, calls };
}

test.before(() => {
  // A worker sandbox points TMPDIR at a per-worker root that may not have been created yet.
  fs.mkdirSync(os.tmpdir(), { recursive: true });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-github-zero-metadata-'));
});

test.after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

test('no metadata file and no injected world reader ⇒ null, with machine id and settings untouched', async () => {
  const env = { HOME: tmpDir };
  assert.equal(fs.existsSync(path.join(tmpDir, '.memda', 'data', 'github-accounts.json')), false);
  const { service, calls } = emptyService({ env });

  const inputs = await service.readLaunchInputs({ sessionId: SESSION_ID });

  assert.equal(inputs, null);
  assert.equal(calls.machineId, 0, 'getMachineId must not be called');
  assert.equal(calls.getSetting, 0, 'dbModule.getSetting must not be called');
  assert.equal(calls.setSetting, 0, 'dbModule.setSetting must not be called');
});

test('an injected readWorld keeps its world (the absence check is the default reader\'s)', async () => {
  const env = { HOME: tmpDir };
  let worldReads = 0;
  const { service, calls } = emptyService({
    env,
    readWorld: async ({ machineId }) => {
      worldReads += 1;
      return { ownerMachineId: machineId, revision: 7, accounts: [], bindings: {} };
    },
  });

  const inputs = await service.readLaunchInputs({ sessionId: SESSION_ID });

  assert.ok(inputs, 'an injected world must still be consulted');
  assert.equal(inputs.machineId, 'm1');
  assert.equal(inputs.world.revision, 7);
  assert.equal(calls.machineId, 1);
  assert.equal(worldReads, 1);
});

test('an explicit account id with no metadata file still refuses (never null)', async () => {
  const env = { HOME: tmpDir };

  // (a) The zero-account production shape: no minted machine identity. The same service answers null
  // when no account is named, and refuses once one is -- the explicit id disables the short-circuit.
  const bare = createGithubSessionService({
    env,
    instanceRole: 'primary',
    dbModule: { getSetting() { return null; }, setSetting() {} },
  });
  assert.equal(await bare.readLaunchInputs({ sessionId: SESSION_ID }), null);
  await assert.rejects(
    () => bare.readLaunchInputs({ sessionId: SESSION_ID, explicitAccountId: CANONICAL_ACCOUNT_ID }),
    (error) => {
      assert.equal(error.code, 'context_unavailable');
      assert.equal(error.hint, 'machine_id');
      return true;
    },
  );

  // (b) With a machine identity present, the explicit call walks the fail-closed path: both spies
  // are reached, so nothing returned null.
  const calls = { machineId: 0, getSetting: 0 };
  const service = createGithubSessionService({
    env,
    instanceRole: 'primary',
    getMachineId: () => { calls.machineId += 1; return 'm1'; },
    dbModule: {
      getSetting() { calls.getSetting += 1; throw new Error('db unavailable'); },
      setSetting() {},
    },
  });
  await assert.rejects(
    () => service.readLaunchInputs({ sessionId: SESSION_ID, explicitAccountId: CANONICAL_ACCOUNT_ID }),
    (error) => {
      assert.equal(error.code, 'context_unavailable');
      assert.equal(error.hint, 'setting_read');
      return true;
    },
  );
  assert.equal(calls.machineId, 1, 'the machine id was read: the short-circuit did not fire');
  assert.equal(calls.getSetting, 1, 'the settings read was reached');
});

test('an lstat outcome that is not ENOENT (ENOTDIR) takes the existing path', async () => {
  const home = fs.mkdtempSync(path.join(tmpDir, 'notdir-'));
  // `<home>/.memda/data` is a FILE, so lstat of `<home>/.memda/data/github-accounts.json` is ENOTDIR.
  fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(home, '.memda', 'data'), 'not a directory\n', 'utf8');
  const { service, calls } = emptyService({
    env: { HOME: home },
    readWorld: async ({ machineId }) => ({ ownerMachineId: machineId, revision: 0, accounts: [], bindings: {} }),
  });

  const inputs = await service.readLaunchInputs({ sessionId: SESSION_ID });

  assert.ok(inputs, 'a non-ENOENT lstat must not read as "no metadata"');
  assert.equal(calls.machineId, 1);
  await fsp.rm(home, { recursive: true, force: true });
});
